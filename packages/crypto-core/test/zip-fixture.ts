/**
 * Minimal ZIP *writer*, for tests only.
 *
 * The reader is worth testing against bytes rather than against a mock, because every bug it can
 * have is a byte-offset bug. Writing the archives here means the tests can also produce the awkward
 * shapes a real Takeout archive has and a hand-rolled fixture would not: ZIP64 fields, a local
 * extra field of a different length from the central one, and a deliberately wrong CRC.
 */

import { crc32 } from "../src/zip.ts";

export interface FixtureEntry {
  name: string;
  data?: Uint8Array;
  /** Compress with deflate rather than storing. */
  deflate?: boolean;
  /** Record ZIP64 placeholders and an extra field, regardless of actual size. */
  zip64?: boolean;
  /** Corrupt the recorded CRC, to prove the reader checks it. */
  badCrc?: boolean;
  /** Set the encrypted flag bit. */
  encrypted?: boolean;
  /** Override the compression method to something unsupported. */
  method?: number;
  /**
   * Extra bytes in the *local* header only. Real archives do this (alignment, timestamps) and it is
   * why the data offset must be computed from the local header rather than assumed.
   */
  localExtraBytes?: number;
  isDirectory?: boolean;
}

const encoder = new TextEncoder();

function u16(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff];
}

function u32(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function u64(value: number): number[] {
  const out: number[] = [];
  let big = BigInt(value);
  for (let i = 0; i < 8; i++) {
    out.push(Number(big & 0xffn));
    big >>= 8n;
  }
  return out;
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream("deflate-raw");
  const writer = stream.writable.getWriter();
  void writer.write(new Uint8Array(bytes)).then(() => writer.close());
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value as Uint8Array);
    total += (value as Uint8Array).length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export async function buildZip(
  entries: FixtureEntry[],
  options: { forceZip64Eocd?: boolean } = {},
): Promise<Uint8Array> {
  // Pieces rather than one array of numbers, so that an entry can be as large as a video.
  const pieces: Uint8Array[] = [];
  let length = 0;
  const emit = (...parts: Array<number[] | Uint8Array>): void => {
    for (const part of parts) {
      pieces.push(part instanceof Uint8Array ? part : Uint8Array.from(part));
      length += part.length;
    }
  };
  const central: number[] = [];
  let count = 0;

  for (const entry of entries) {
    const name = entry.isDirectory && !entry.name.endsWith("/") ? `${entry.name}/` : entry.name;
    const nameBytes = encoder.encode(name);
    const raw = entry.data ?? new Uint8Array(0);
    const deflated = entry.deflate ? await deflateRaw(raw) : raw;
    const method = entry.method ?? (entry.deflate ? 8 : 0);
    const crc = entry.badCrc ? (crc32(raw) ^ 0xffff) >>> 0 : crc32(raw);
    const flags = 0x0800 | (entry.encrypted ? 0x0001 : 0);
    const localOffset = length;

    const localExtra = new Uint8Array(entry.localExtraBytes ?? 0).fill(0);

    emit(
      u32(0x04034b50),
      u16(entry.zip64 ? 45 : 20),
      u16(flags),
      u16(method),
      u16(0x6000), // 12:00:00
      u16(0x5621), // 2023-01-01
      u32(crc),
      u32(entry.zip64 ? 0xffffffff : deflated.length),
      u32(entry.zip64 ? 0xffffffff : raw.length),
      u16(nameBytes.length),
      u16(localExtra.length),
      nameBytes,
      localExtra,
      deflated,
    );

    // ZIP64 extra field: only the fields that saturated, in order (uncompressed, compressed,
    // offset). Writing all three unconditionally is the mistake this fixture exists to catch.
    const zip64Extra = entry.zip64 ? [...u16(0x0001), ...u16(24), ...u64(raw.length), ...u64(deflated.length), ...u64(localOffset)] : [];

    central.push(
      ...u32(0x02014b50),
      ...u16(entry.zip64 ? 45 : 20),
      ...u16(entry.zip64 ? 45 : 20),
      ...u16(flags),
      ...u16(method),
      ...u16(0x6000),
      ...u16(0x5621),
      ...u32(crc),
      ...u32(entry.zip64 ? 0xffffffff : deflated.length),
      ...u32(entry.zip64 ? 0xffffffff : raw.length),
      ...u16(nameBytes.length),
      ...u16(zip64Extra.length),
      ...u16(0), // comment length
      ...u16(0), // disk start
      ...u16(0), // internal attributes
      ...u32(0), // external attributes
      ...u32(entry.zip64 ? 0xffffffff : localOffset),
      ...nameBytes,
      ...zip64Extra,
    );
    count++;
  }

  const centralOffset = length;
  emit(central);

  const useZip64Eocd = options.forceZip64Eocd ?? entries.some((e) => e.zip64);
  if (useZip64Eocd) {
    const zip64EocdOffset = length;
    emit(
      u32(0x06064b50),
      u64(44), // size of this record, excluding the 12-byte prefix
      u16(45),
      u16(45),
      u32(0),
      u32(0),
      u64(count),
      u64(count),
      u64(central.length),
      u64(centralOffset),
      u32(0x07064b50),
      u32(0),
      u64(zip64EocdOffset),
      u32(1),
    );
  }

  emit(
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(useZip64Eocd ? 0xffff : count),
    u16(useZip64Eocd ? 0xffff : count),
    u32(useZip64Eocd ? 0xffffffff : central.length),
    u32(useZip64Eocd ? 0xffffffff : centralOffset),
    u16(0),
  );

  const out = new Uint8Array(length);
  let at = 0;
  for (const piece of pieces) {
    out.set(piece, at);
    at += piece.length;
  }
  return out;
}

/** A Takeout sidecar, shaped like the real thing. */
export function sidecarJson(
  title: string,
  options: { takenAt?: number; latitude?: number; longitude?: number; people?: string[]; description?: string } = {},
): string {
  return JSON.stringify({
    title,
    description: options.description ?? "",
    imageViews: "0",
    creationTime: { timestamp: String(options.takenAt ?? 1_600_000_000), formatted: "" },
    photoTakenTime: { timestamp: String(options.takenAt ?? 1_600_000_000), formatted: "" },
    geoData: {
      latitude: options.latitude ?? 0,
      longitude: options.longitude ?? 0,
      altitude: 0,
      latitudeSpan: 0,
      longitudeSpan: 0,
    },
    geoDataExif: {
      latitude: options.latitude ?? 0,
      longitude: options.longitude ?? 0,
      altitude: 0,
      latitudeSpan: 0,
      longitudeSpan: 0,
    },
    people: (options.people ?? []).map((name) => ({ name })),
    favorited: false,
  });
}
