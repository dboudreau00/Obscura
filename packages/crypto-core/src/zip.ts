/**
 * Random-access ZIP reader.
 *
 * Exists because Google Takeout hands you multi-gigabyte `.zip` archives and the only sane way to
 * import them is to read the central directory, then pull one entry at a time. Streaming from the
 * front (the usual `unzip` approach) would mean holding the whole archive, and a browser tab cannot.
 *
 * Scope is deliberately narrow — this is not a general ZIP library:
 *  - store (method 0) and deflate (method 8) only; Takeout uses nothing else
 *  - ZIP64 supported, because a 50 GB photo library is routine and 4 GB is not a lot of photos
 *  - encrypted entries are rejected rather than silently skipped
 *
 * CRC-32 is verified on every entry. An archive that arrives over a flaky connection is common
 * enough that "the import succeeded but three photos are corrupt" is a real failure mode, and it is
 * one the user would only discover years later when they open the file.
 */

import { FormatError } from "./errors.ts";
import type { ByteStream } from "./types.ts";

const EOCD_SIG = 0x06054b50;
const EOCD64_SIG = 0x06064b50;
const EOCD64_LOCATOR_SIG = 0x07064b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

const EOCD_MIN_SIZE = 22;
/** EOCD plus the largest possible archive comment (0xFFFF). */
const EOCD_MAX_SCAN = EOCD_MIN_SIZE + 0xffff;
const CENTRAL_HEADER_SIZE = 46;
const LOCAL_HEADER_SIZE = 30;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

/** How much of an archive is read at a time. */
const SLICE_BYTES = 4 * 1024 * 1024;

/** Flag bit 0. Any form of ZIP encryption — traditional PKWARE or AES. */
const FLAG_ENCRYPTED = 0x0001;
/** Flag bit 11: the filename is UTF-8 rather than CP437. */
const FLAG_UTF8 = 0x0800;

/**
 * A seekable source of bytes.
 *
 * `Blob`/`File` satisfies this in the browser without ever loading the archive into memory; tests
 * use a plain byte array. Ranges are half-open `[start, end)`.
 */
export interface ByteSource {
  readonly size: number;
  read(start: number, end: number): Promise<Uint8Array>;
}

export function bytesSource(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.length,
    async read(start, end) {
      return bytes.subarray(Math.max(0, start), Math.min(bytes.length, end));
    },
  };
}

/** Wraps a `Blob` or `File`. The browser reads only the slice requested. */
export function blobSource(blob: Blob): ByteSource {
  return {
    size: blob.size,
    async read(start, end) {
      return new Uint8Array(await blob.slice(start, end).arrayBuffer());
    },
  };
}

export interface ZipEntry {
  /** Path within the archive, using forward slashes. */
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  method: number;
  /** DOS timestamp converted to epoch milliseconds, or null when unset. */
  modifiedAt: number | null;
  localHeaderOffset: number;
  isDirectory: boolean;
}

// ── little-endian readers (ZIP is LE; the vault format is BE, so these stay local) ──────────────

function u16(b: Uint8Array, off: number): number {
  return (b[off] as number) | ((b[off + 1] as number) << 8);
}

function u32(b: Uint8Array, off: number): number {
  // `>>> 0` because the sign bit is meaningful here: a 4 GB offset must not come back negative.
  return (
    ((b[off] as number) |
      ((b[off + 1] as number) << 8) |
      ((b[off + 2] as number) << 16) |
      ((b[off + 3] as number) << 24)) >>>
    0
  );
}

function u64(b: Uint8Array, off: number): number {
  const value = new DataView(b.buffer, b.byteOffset, b.byteLength).getBigUint64(off, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new FormatError("zip entry is larger than Number.MAX_SAFE_INTEGER");
  }
  return Number(value);
}

/** DOS date/time → epoch ms. Local time with no zone, which is all ZIP records. */
function dosTimeToEpochMs(time: number, date: number): number | null {
  if (date === 0 && time === 0) return null;
  const year = 1980 + ((date >> 9) & 0x7f);
  const month = (date >> 5) & 0x0f;
  const day = date & 0x1f;
  const hour = (time >> 11) & 0x1f;
  const minute = (time >> 5) & 0x3f;
  const second = (time & 0x1f) * 2;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

// ── CRC-32 ──────────────────────────────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, seed = 0): number {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c = (CRC_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ── reader ──────────────────────────────────────────────────────────────────────────────────────

const utf8Decoder = new TextDecoder("utf-8");
/**
 * CP437 is the ZIP default for non-UTF-8 names. Decoding it as latin1 is wrong for box-drawing
 * characters but right for every accented letter that shows up in a real filename, and Takeout sets
 * the UTF-8 flag anyway — this is the fallback for archives repacked by other tools.
 */
const latin1Decoder = new TextDecoder("latin1");

export class ZipReader {
  readonly entries: ZipEntry[];
  private readonly source: ByteSource;

  private constructor(source: ByteSource, entries: ZipEntry[]) {
    this.source = source;
    this.entries = entries;
  }

  static async open(source: ByteSource): Promise<ZipReader> {
    if (source.size < EOCD_MIN_SIZE) throw new FormatError("file is too small to be a zip archive");

    const scanLength = Math.min(source.size, EOCD_MAX_SCAN);
    const tail = await source.read(source.size - scanLength, source.size);

    let eocdOffset = -1;
    for (let i = tail.length - EOCD_MIN_SIZE; i >= 0; i--) {
      if (u32(tail, i) === EOCD_SIG) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) {
      throw new FormatError("not a zip archive (no end-of-central-directory record)");
    }

    let entryCount = u16(tail, eocdOffset + 10);
    let centralSize = u32(tail, eocdOffset + 12);
    let centralOffset = u32(tail, eocdOffset + 16);

    // ZIP64: the 32-bit fields saturate at 0xFFFF/0xFFFFFFFF and the real values live in a ZIP64
    // EOCD record, located via a 20-byte locator immediately before the EOCD.
    const saturated =
      entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff;
    if (saturated && eocdOffset >= 20 && u32(tail, eocdOffset - 20) === EOCD64_LOCATOR_SIG) {
      const zip64EocdOffset = u64(tail, eocdOffset - 20 + 8);
      const zip64 = await source.read(zip64EocdOffset, zip64EocdOffset + 56);
      if (u32(zip64, 0) !== EOCD64_SIG) throw new FormatError("zip64 end-of-central-directory is missing");
      entryCount = u64(zip64, 32);
      centralSize = u64(zip64, 40);
      centralOffset = u64(zip64, 48);
    }

    if (centralOffset + centralSize > source.size) {
      throw new FormatError("zip central directory extends past the end of the file");
    }

    const central = await source.read(centralOffset, centralOffset + centralSize);
    const entries: ZipEntry[] = [];
    let cursor = 0;
    for (let i = 0; i < entryCount; i++) {
      if (cursor + CENTRAL_HEADER_SIZE > central.length) {
        throw new FormatError("zip central directory is truncated");
      }
      if (u32(central, cursor) !== CENTRAL_SIG) {
        throw new FormatError(`zip central directory entry ${i} has a bad signature`);
      }

      const flags = u16(central, cursor + 8);
      if (flags & FLAG_ENCRYPTED) {
        throw new FormatError(
          "This archive is encrypted. Obscura cannot import password-protected zip files. " +
            "Extract it first, or download the Takeout archive again without a password.",
        );
      }

      const method = u16(central, cursor + 10);
      const modTime = u16(central, cursor + 12);
      const modDate = u16(central, cursor + 14);
      const crc = u32(central, cursor + 16);
      let compressedSize = u32(central, cursor + 20);
      let uncompressedSize = u32(central, cursor + 24);
      const nameLength = u16(central, cursor + 28);
      const extraLength = u16(central, cursor + 30);
      const commentLength = u16(central, cursor + 32);
      let localHeaderOffset = u32(central, cursor + 42);

      const nameBytes = central.subarray(
        cursor + CENTRAL_HEADER_SIZE,
        cursor + CENTRAL_HEADER_SIZE + nameLength,
      );
      const name = (flags & FLAG_UTF8 ? utf8Decoder : latin1Decoder).decode(nameBytes);

      const extra = central.subarray(
        cursor + CENTRAL_HEADER_SIZE + nameLength,
        cursor + CENTRAL_HEADER_SIZE + nameLength + extraLength,
      );

      // The ZIP64 extra field carries only the fields that saturated, in a fixed order. Reading them
      // unconditionally is the classic bug: the field is shorter than 28 bytes when only some
      // saturated.
      let extraCursor = 0;
      while (extraCursor + 4 <= extra.length) {
        const headerId = u16(extra, extraCursor);
        const dataSize = u16(extra, extraCursor + 2);
        if (headerId === 0x0001) {
          let zip64Cursor = extraCursor + 4;
          if (uncompressedSize === 0xffffffff) {
            uncompressedSize = u64(extra, zip64Cursor);
            zip64Cursor += 8;
          }
          if (compressedSize === 0xffffffff) {
            compressedSize = u64(extra, zip64Cursor);
            zip64Cursor += 8;
          }
          if (localHeaderOffset === 0xffffffff) {
            localHeaderOffset = u64(extra, zip64Cursor);
            zip64Cursor += 8;
          }
          break;
        }
        extraCursor += 4 + dataSize;
      }

      entries.push({
        name,
        compressedSize,
        uncompressedSize,
        crc32: crc,
        method,
        modifiedAt: dosTimeToEpochMs(modTime, modDate),
        localHeaderOffset,
        isDirectory: name.endsWith("/"),
      });

      cursor += CENTRAL_HEADER_SIZE + nameLength + extraLength + commentLength;
    }

    return new ZipReader(source, entries);
  }

  /**
   * Read and decompress one entry into memory.
   *
   * Returns the full plaintext, so the caller decides what "too big" means — see `maxBytes`. For anything
   * that may be a long video, {@link streamEntry}.
   */
  async readEntry(entry: ZipEntry, options: { maxBytes?: number } = {}): Promise<Uint8Array> {
    const limit = options.maxBytes ?? Number.POSITIVE_INFINITY;
    if (entry.uncompressedSize > limit) {
      throw new FormatError(
        `${entry.name} is ${entry.uncompressedSize} bytes, above the ${limit}-byte limit`,
      );
    }
    // Collected first and joined afterwards. The size in the archive is a claim, and allocating what it says
    // would let a few bytes ask for all the memory there is.
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of this.streamEntry(entry)) {
      parts.push(part);
      size += part.length;
    }
    if (parts.length === 1) return parts[0] as Uint8Array;
    const out = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  /**
   * Read and decompress one entry piece by piece.
   *
   * Size and checksum are verified at the end, so what was handed out counts only once this has finished
   * without throwing.
   */
  async *streamEntry(entry: ZipEntry): AsyncGenerator<Uint8Array, void, undefined> {
    if (entry.isDirectory) return;

    // The local header repeats the name and extra fields, and its extra field length routinely
    // differs from the central one — so the data offset must be computed from the local header, not
    // assumed. Getting this wrong yields data shifted by a few bytes, which inflate reports as
    // corruption rather than as a seek error.
    const header = await this.source.read(
      entry.localHeaderOffset,
      entry.localHeaderOffset + LOCAL_HEADER_SIZE,
    );
    if (u32(header, 0) !== LOCAL_SIG) {
      throw new FormatError(`zip local header for ${entry.name} has a bad signature`);
    }
    const dataOffset =
      entry.localHeaderOffset + LOCAL_HEADER_SIZE + u16(header, 26) + u16(header, 28);

    const stored = this.slices(entry, dataOffset);
    let plaintext: ByteStream;
    if (entry.method === METHOD_STORE) {
      plaintext = stored;
    } else if (entry.method === METHOD_DEFLATE) {
      plaintext = inflateRaw(entry, stored);
    } else {
      throw new FormatError(
        `zip entry ${entry.name} uses compression method ${entry.method}, which is not supported`,
      );
    }

    let size = 0;
    let crc = 0;
    for await (const part of plaintext) {
      size += part.length;
      if (size > entry.uncompressedSize) break; // more than announced: stop before it fills the disk
      crc = crc32(part, crc);
      yield part;
    }
    if (size !== entry.uncompressedSize) {
      throw new FormatError(
        `${entry.name} does not have the ${entry.uncompressedSize} bytes the archive says: the archive is damaged.`,
      );
    }
    if (crc !== entry.crc32) {
      throw new FormatError(
        `${entry.name} failed its CRC check: the archive is damaged. ` +
          "Download it again rather than importing damaged files.",
      );
    }
  }

  /** The stored bytes of an entry, a slice at a time. */
  private async *slices(entry: ZipEntry, dataOffset: number): AsyncGenerator<Uint8Array, void, undefined> {
    for (let at = 0; at < entry.compressedSize; at += SLICE_BYTES) {
      const wanted = Math.min(SLICE_BYTES, entry.compressedSize - at);
      const slice = await this.source.read(dataOffset + at, dataOffset + at + wanted);
      if (slice.length !== wanted) throw new FormatError(`zip entry ${entry.name} is truncated`);
      yield slice;
    }
  }
}

/**
 * Raw DEFLATE via the platform. Present in Node 22+ and every current browser, which is why this
 * package carries no compression dependency at all.
 */
async function* inflateRaw(
  entry: ZipEntry,
  compressed: AsyncGenerator<Uint8Array, void, undefined>,
): AsyncGenerator<Uint8Array, void, undefined> {
  // Fed on demand, so that a slow receiver does not leave a whole video waiting in memory.
  let readFailure: unknown = null;
  const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      try {
        const { done, value } = await compressed.next();
        if (done) controller.close();
        else controller.enqueue(value as Uint8Array<ArrayBuffer>);
      } catch (error) {
        readFailure = error;
        throw error;
      }
    },
    async cancel() {
      await compressed.return();
    },
  });
  const reader = input.pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } catch (error) {
    if (error === readFailure) throw error; // the archive could not be read, which says nothing about it
    throw new FormatError(`${entry.name} does not decompress: the archive is damaged.`);
  } finally {
    await reader.cancel().catch(() => {});
  }
}
