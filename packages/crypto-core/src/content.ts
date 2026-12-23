/**
 * Chunked content encryption. See docs/CRYPTO-SPEC.md §5.
 *
 * Layout: `header(92) || chunk(0) || chunk(1) || …`, where each chunk is
 * `chunkSize` plaintext bytes sealed under AES-256-GCM with a per-file key.
 *
 * Chunking is what makes the format usable for media: files stream, resume, and seek without ever
 * materialising the whole plaintext, and a plaintext byte range maps arithmetically to a ciphertext
 * byte range (see {@link contentRange}) so video can be played straight off a ranged HTTP request.
 */

import { gcm } from "@noble/ciphers/aes.js";
import { FormatError, IntegrityError } from "./errors.ts";
import {
  concat,
  readUint16BE,
  readUint32BE,
  readUint64BE,
  timingSafeEqual,
  uint16BE,
  uint32BE,
  uint64BE,
  utf8,
} from "./encoding.ts";
import { randomBytes } from "./kdf.ts";
import {
  DEFAULT_CHUNK_SIZE,
  GCM_NONCE_LEN,
  GCM_TAG_LEN,
  HEADER_LEN,
  MAGIC,
  NONCE_SEED_LEN,
  SUBKEY_LEN,
  type ByteStream,
  type ContentHeader,
} from "./types.ts";

const HDR_PAYLOAD_LEN = 52; // fileKey(32) + nonceSeed(8) + plaintextSize(8) + chunkSize(4)
const FLAGS = 0x0000;

/**
 * Chunk indices are a 32-bit counter inside a 12-byte nonce (`nonceSeed(8) || uint32BE(index)`), so
 * a file may not have more chunks than that counter can distinguish. Past 2³² the index wraps and
 * two chunks of one file are sealed under the same key *and* the same nonce, which is the failure
 * AES-GCM does not survive: it leaks the XOR of the two plaintexts and exposes the authentication
 * subkey, so an attacker can forge chunks at will.
 *
 * Unreachable at the 256 KiB default — it would take an exabyte — but `chunkSize` is a parameter,
 * and at the format's 1 KiB minimum a 4 TB file gets there. Cheap to assert, catastrophic to miss.
 */
const MAX_CHUNK_COUNT = 0xffffffff;

export function chunkCountFor(plaintextSize: number, chunkSize: number): number {
  const count = Math.max(1, Math.ceil(plaintextSize / chunkSize));
  if (count > MAX_CHUNK_COUNT) {
    throw new FormatError(
      `a ${plaintextSize}-byte file in ${chunkSize}-byte chunks needs ${count} chunks, over the ` +
        `${MAX_CHUNK_COUNT} the nonce counter can address; use a larger chunk size`,
    );
  }
  return count;
}

/** Exact ciphertext length for a plaintext of `plaintextSize`. Invertible — see {@link plaintextSizeOf}. */
export function ciphertextSizeOf(plaintextSize: number, chunkSize = DEFAULT_CHUNK_SIZE): number {
  return HEADER_LEN + plaintextSize + GCM_TAG_LEN * chunkCountFor(plaintextSize, chunkSize);
}

/** Inverse of {@link ciphertextSizeOf}; lets a client show file sizes without decrypting anything. */
export function plaintextSizeOf(ciphertextSize: number, chunkSize = DEFAULT_CHUNK_SIZE): number {
  const body = ciphertextSize - HEADER_LEN;
  if (body < GCM_TAG_LEN) throw new FormatError("ciphertext is too short to be a valid OBSCURA-1 file");
  const perChunk = chunkSize + GCM_TAG_LEN;
  const fullChunks = Math.floor(body / perChunk);
  const remainder = body - fullChunks * perChunk;
  if (remainder === 0) return fullChunks * chunkSize;
  if (remainder < GCM_TAG_LEN) throw new FormatError("ciphertext length is not a valid OBSCURA-1 size");
  return fullChunks * chunkSize + (remainder - GCM_TAG_LEN);
}

function headerAad(vaultId: string): Uint8Array {
  return concat(MAGIC, uint16BE(1), uint16BE(FLAGS), utf8(vaultId));
}

function chunkNonce(nonceSeed: Uint8Array, index: number): Uint8Array {
  return concat(nonceSeed, uint32BE(index));
}

function chunkAad(headerTag: Uint8Array, index: number, chunkCount: number): Uint8Array {
  return concat(headerTag, uint32BE(index), uint32BE(chunkCount));
}

/**
 * Build a file header for a plaintext of known size.
 *
 * `fileKey` and `nonceSeed` are fresh per file. Because `fileKey` is unique, chunk nonces cannot
 * collide across files even though chunk indices restart at zero for every file.
 */
export function buildHeader(
  encKey: Uint8Array,
  vaultId: string,
  plaintextSize: number,
  chunkSize = DEFAULT_CHUNK_SIZE,
  deterministic?: { fileKey: Uint8Array; nonceSeed: Uint8Array; headerNonce: Uint8Array },
): { bytes: Uint8Array; header: ContentHeader } {
  const fileKey = deterministic?.fileKey ?? randomBytes(SUBKEY_LEN);
  const nonceSeed = deterministic?.nonceSeed ?? randomBytes(NONCE_SEED_LEN);
  const headerNonce = deterministic?.headerNonce ?? randomBytes(GCM_NONCE_LEN);

  const payload = concat(fileKey, nonceSeed, uint64BE(plaintextSize), uint32BE(chunkSize));
  if (payload.length !== HDR_PAYLOAD_LEN) throw new FormatError("header payload length mismatch");

  const hdrCipher = gcm(encKey, headerNonce, headerAad(vaultId)).encrypt(payload);
  const bytes = concat(MAGIC, uint16BE(1), uint16BE(FLAGS), headerNonce, hdrCipher);
  if (bytes.length !== HEADER_LEN) throw new FormatError("header length mismatch");

  return {
    bytes,
    header: {
      fileKey,
      nonceSeed,
      plaintextSize,
      chunkSize,
      chunkCount: chunkCountFor(plaintextSize, chunkSize),
      headerTag: hdrCipher.slice(hdrCipher.length - GCM_TAG_LEN),
    },
  };
}

export function parseHeader(encKey: Uint8Array, vaultId: string, bytes: Uint8Array): ContentHeader {
  if (bytes.length < HEADER_LEN) throw new FormatError("truncated header");
  if (!timingSafeEqual(bytes.slice(0, 8), MAGIC)) throw new FormatError("not an OBSCURA-1 file");

  const version = readUint16BE(bytes, 8);
  if (version !== 1) throw new FormatError(`unsupported format version ${version}`);
  // The flags are not covered by the header's authentication, so a set bit is either damage or a feature
  // this version does not know. Ignoring it would make the field useless to whoever needs it next.
  const flags = readUint16BE(bytes, 10);
  if (flags !== FLAGS) throw new FormatError(`unsupported format flags 0x${flags.toString(16)}`);

  const headerNonce = bytes.slice(12, 12 + GCM_NONCE_LEN);
  const hdrCipher = bytes.slice(24, HEADER_LEN);

  let payload: Uint8Array;
  try {
    payload = gcm(encKey, headerNonce, headerAad(vaultId)).decrypt(hdrCipher);
  } catch {
    throw new IntegrityError("the file is damaged or belongs to another vault");
  }

  // payload layout: fileKey[0..32) nonceSeed[32..40) plaintextSize[40..48) chunkSize[48..52)
  const plaintextSize = readUint64BE(payload, SUBKEY_LEN + NONCE_SEED_LEN);
  const chunkSize = readUint32BE(payload, SUBKEY_LEN + NONCE_SEED_LEN + 8);
  if (chunkSize <= 0 || chunkSize > 64 * 1024 * 1024) throw new FormatError("implausible chunk size");

  return {
    fileKey: payload.slice(0, SUBKEY_LEN),
    nonceSeed: payload.slice(SUBKEY_LEN, SUBKEY_LEN + NONCE_SEED_LEN),
    plaintextSize,
    chunkSize,
    chunkCount: chunkCountFor(plaintextSize, chunkSize),
    headerTag: hdrCipher.slice(hdrCipher.length - GCM_TAG_LEN),
  };
}

function assertChunkIndex(header: ContentHeader, index: number): void {
  if (index < 0 || index >= header.chunkCount) {
    throw new FormatError(`chunk index ${index} out of range (0..${header.chunkCount - 1})`);
  }
}

function damagedChunk(header: ContentHeader, index: number): IntegrityError {
  return new IntegrityError(`the file is damaged: part ${index + 1} of ${header.chunkCount} failed its check`);
}

export function encryptChunk(header: ContentHeader, index: number, plaintext: Uint8Array): Uint8Array {
  assertChunkIndex(header, index);
  return gcm(
    header.fileKey,
    chunkNonce(header.nonceSeed, index),
    chunkAad(header.headerTag, index, header.chunkCount),
  ).encrypt(plaintext);
}

export function decryptChunk(header: ContentHeader, index: number, ciphertext: Uint8Array): Uint8Array {
  assertChunkIndex(header, index);
  try {
    return gcm(
      header.fileKey,
      chunkNonce(header.nonceSeed, index),
      chunkAad(header.headerTag, index, header.chunkCount),
    ).decrypt(ciphertext);
  } catch {
    // Binding index and chunkCount into the AAD means reordering, truncation, extension, and
    // cross-file transplantation all land here rather than silently producing wrong plaintext.
    throw damagedChunk(header, index);
  }
}

/**
 * One-shot encryption in one go, without a promise. The vault itself uses {@link sealContent}, which gives the
 * same bytes many times faster; this one is what the vectors and small tools build on.
 */
export function encryptContent(
  encKey: Uint8Array,
  vaultId: string,
  plaintext: Uint8Array,
  chunkSize = DEFAULT_CHUNK_SIZE,
): Uint8Array {
  const { bytes, header } = buildHeader(encKey, vaultId, plaintext.length, chunkSize);
  const parts: Uint8Array[] = [bytes];
  for (let i = 0; i < header.chunkCount; i++) {
    parts.push(encryptChunk(header, i, plaintext.subarray(i * chunkSize, (i + 1) * chunkSize)));
  }
  return concat(...parts);
}

/** One-shot decryption. Verifies the declared plaintext size, so truncation cannot go unnoticed. */
export function decryptContent(encKey: Uint8Array, vaultId: string, ciphertext: Uint8Array): Uint8Array {
  const header = parseHeader(encKey, vaultId, ciphertext);
  const expected = ciphertextSizeOf(header.plaintextSize, header.chunkSize);
  if (ciphertext.length !== expected) {
    throw new IntegrityError(
      `ciphertext length ${ciphertext.length} does not match the authenticated size ${expected}`,
    );
  }
  const parts: Uint8Array[] = [];
  let offset = HEADER_LEN;
  for (let i = 0; i < header.chunkCount; i++) {
    const remaining = header.plaintextSize - i * header.chunkSize;
    const take = Math.min(header.chunkSize, Math.max(0, remaining)) + GCM_TAG_LEN;
    parts.push(decryptChunk(header, i, ciphertext.subarray(offset, offset + take)));
    offset += take;
  }
  return concat(...parts);
}

// ── streaming ─────────────────────────────────────────────────────────────────

/**
 * How much of a file is worked on at once: enough to keep several cores busy, and all the memory that a file
 * of any size takes.
 */
const WINDOW_BYTES = 4 * 1024 * 1024;

function chunksPerWindow(chunkSize: number): number {
  return Math.max(1, Math.floor(WINDOW_BYTES / chunkSize));
}

/**
 * AES-256-GCM for the chunks of one file, through WebCrypto where there is one.
 *
 * The browser's own AES is about forty times faster than one written in JavaScript, and this is where all the
 * bytes go. It only exists on HTTPS and localhost, so the JavaScript one stays as the fallback. Both give the
 * same bytes; `content.test.ts` holds each of them to the shared vectors.
 */
async function chunkCipher(
  header: ContentHeader,
  use: "encrypt" | "decrypt",
): Promise<(index: number, data: Uint8Array) => Promise<Uint8Array>> {
  const subtle = globalThis.crypto?.subtle as SubtleCrypto | undefined;
  if (!subtle) {
    return async (index, data) =>
      use === "encrypt" ? encryptChunk(header, index, data) : decryptChunk(header, index, data);
  }
  // WebCrypto takes any Uint8Array. The type asks for proof that the buffer is not shared, and a copy made to
  // satisfy it would cost as much as the encryption.
  const bytes = (data: Uint8Array) => data as Uint8Array<ArrayBuffer>;
  const key = await subtle.importKey("raw", bytes(header.fileKey), "AES-GCM", false, [use]);
  return async (index, data) => {
    assertChunkIndex(header, index);
    const algorithm = {
      name: "AES-GCM",
      iv: bytes(chunkNonce(header.nonceSeed, index)),
      additionalData: bytes(chunkAad(header.headerTag, index, header.chunkCount)),
      tagLength: GCM_TAG_LEN * 8,
    };
    try {
      return new Uint8Array(await subtle[use](algorithm, key, bytes(data)));
    } catch (error) {
      if (use === "decrypt" && (error as Error).name === "OperationError") throw damagedChunk(header, index);
      throw error;
    }
  };
}

/**
 * Encrypt a source of known length: the header first, then sealed chunks in order.
 *
 * Throws when the source ends early or runs long, which can only show at the end. Whoever stores the result
 * must not make it visible before this has finished.
 */
export async function* sealStream(
  encKey: Uint8Array,
  vaultId: string,
  plaintextSize: number,
  source: ByteStream,
  chunkSize = DEFAULT_CHUNK_SIZE,
): AsyncGenerator<Uint8Array, void, undefined> {
  const { bytes, header } = buildHeader(encKey, vaultId, plaintextSize, chunkSize);
  yield bytes;
  yield* sealChunks(header, source);
}

/** The chunks of {@link sealStream} under a given header. */
export async function* sealChunks(
  header: ContentHeader,
  source: ByteStream,
): AsyncGenerator<Uint8Array, void, undefined> {
  const { chunkSize, plaintextSize } = header;
  const seal = await chunkCipher(header, "encrypt");
  const window = new Uint8Array(Math.min(plaintextSize, chunksPerWindow(chunkSize) * chunkSize));
  let filled = 0;
  let received = 0;
  let index = 0;

  const flush = (): Promise<Uint8Array[]> => {
    const work: Promise<Uint8Array>[] = [];
    for (let at = 0; at < filled; at += chunkSize) {
      work.push(seal(index++, window.subarray(at, Math.min(at + chunkSize, filled))));
    }
    filled = 0;
    return Promise.all(work);
  };

  for await (const piece of source) {
    received += piece.length;
    if (received > plaintextSize) {
      throw new FormatError(`the file is longer than the ${plaintextSize} bytes it was said to have`);
    }
    for (let at = 0; at < piece.length; ) {
      const take = Math.min(piece.length - at, window.length - filled);
      window.set(piece.subarray(at, at + take), filled);
      filled += take;
      at += take;
      if (filled === window.length) yield* await flush();
    }
  }
  if (received !== plaintextSize) {
    throw new FormatError(`the file ended after ${received} of ${plaintextSize} bytes`);
  }
  if (plaintextSize === 0) yield await seal(0, window); // an empty file is one empty, authenticated chunk
  else if (filled > 0) yield* await flush();
}

/**
 * Decrypt an object piece by piece. `fetch` gives an inclusive byte range of the stored object, and less than
 * that where the object ends.
 *
 * Every piece is authenticated before it is handed out, and its place in the file with it. That the file is
 * complete is only known at the end, so a receiver keeps nothing it was given when this throws.
 */
export async function* openStream(
  encKey: Uint8Array,
  vaultId: string,
  fetch: (start: number, end: number) => Promise<Uint8Array>,
): AsyncGenerator<Uint8Array, void, undefined> {
  // One request for the header and the first chunks: most files need no second one.
  let bytes = await fetch(0, HEADER_LEN + WINDOW_BYTES);
  const header = parseHeader(encKey, vaultId, bytes);
  bytes = bytes.subarray(HEADER_LEN);

  const open = await chunkCipher(header, "decrypt");
  const step = header.chunkSize + GCM_TAG_LEN;
  const total = ciphertextSizeOf(header.plaintextSize, header.chunkSize);
  let index = 0;
  for (;;) {
    const offset = HEADER_LEN + index * step;
    if (offset + bytes.length > total) {
      throw new IntegrityError(`the file is damaged: more than the ${total} bytes that belong to it are stored`);
    }
    const last = offset + bytes.length === total;
    const count = last ? header.chunkCount - index : Math.floor(bytes.length / step);
    const work: Promise<Uint8Array>[] = [];
    for (let i = 0; i < count; i++) {
      work.push(open(index + i, bytes.subarray(i * step, Math.min((i + 1) * step, bytes.length))));
    }
    yield* await Promise.all(work);
    index += count;
    if (index === header.chunkCount) return;

    // Up to one byte past the end, so that something appended to the object shows.
    const start = HEADER_LEN + index * step;
    const wanted = Math.min(chunksPerWindow(header.chunkSize) * step, total - start + 1);
    bytes = await fetch(start, start + wanted - 1);
    if (bytes.length < Math.min(wanted, total - start)) {
      throw new IntegrityError(`the file is damaged: it was cut short at ${start + bytes.length} of ${total} bytes`);
    }
  }
}

/** {@link encryptContent} without blocking, and much faster. */
export async function sealContent(
  encKey: Uint8Array,
  vaultId: string,
  plaintext: Uint8Array,
  chunkSize = DEFAULT_CHUNK_SIZE,
): Promise<Uint8Array> {
  const out = new Uint8Array(ciphertextSizeOf(plaintext.length, chunkSize));
  let at = 0;
  for await (const part of sealStream(encKey, vaultId, plaintext.length, [plaintext], chunkSize)) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** {@link decryptContent} without blocking, and much faster. */
export async function openContent(
  encKey: Uint8Array,
  vaultId: string,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const range = async (start: number, end: number) => ciphertext.subarray(start, end + 1);
  for await (const part of openStream(encKey, vaultId, range)) {
    parts.push(part);
    size += part.length;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Read a `Blob` or `File` piece by piece. Slices rather than `stream()`, which not every browser can iterate. */
export async function* blobStream(blob: Blob): AsyncGenerator<Uint8Array, void, undefined> {
  for (let at = 0; at < blob.size; at += WINDOW_BYTES) {
    yield new Uint8Array(await blob.slice(at, at + WINDOW_BYTES).arrayBuffer());
  }
}

/**
 * Map a plaintext byte range to the ciphertext byte range that covers it.
 *
 * This is what makes seeking work: to play from 2 minutes into a video, ask the backend for exactly
 * the covering ciphertext bytes rather than downloading the file. `skip` is how many plaintext bytes
 * to discard from the front of the decrypted result to land on the requested offset.
 *
 * A range that starts at or past the end of the file is empty: `end` is one before `start` and there is no
 * chunk to read. The other two implementations answer the same way.
 */
export function contentRange(
  plaintextStart: number,
  plaintextLength: number,
  header: Pick<ContentHeader, "chunkSize" | "plaintextSize" | "chunkCount">,
): { start: number; end: number; firstChunk: number; lastChunk: number; skip: number } {
  if (plaintextStart < 0 || plaintextLength < 0) throw new FormatError("negative range");
  if (plaintextLength === 0 || plaintextStart >= header.plaintextSize) {
    return { start: HEADER_LEN, end: HEADER_LEN - 1, firstChunk: 0, lastChunk: -1, skip: 0 };
  }
  const clampedEnd = Math.min(plaintextStart + plaintextLength, header.plaintextSize);
  const firstChunk = Math.floor(plaintextStart / header.chunkSize);
  const lastChunk = Math.min(
    header.chunkCount - 1,
    Math.max(firstChunk, Math.ceil(clampedEnd / header.chunkSize) - 1),
  );
  const perChunk = header.chunkSize + GCM_TAG_LEN;
  const start = HEADER_LEN + firstChunk * perChunk;

  let end = start;
  for (let i = firstChunk; i <= lastChunk; i++) {
    const remaining = header.plaintextSize - i * header.chunkSize;
    end += Math.min(header.chunkSize, Math.max(0, remaining)) + GCM_TAG_LEN;
  }

  return {
    start,
    end: end - 1, // inclusive, matching HTTP Range semantics
    firstChunk,
    lastChunk,
    skip: plaintextStart - firstChunk * header.chunkSize,
  };
}
