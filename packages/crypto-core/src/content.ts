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

export function encryptChunk(header: ContentHeader, index: number, plaintext: Uint8Array): Uint8Array {
  if (index < 0 || index >= header.chunkCount) {
    throw new FormatError(`chunk index ${index} out of range (0..${header.chunkCount - 1})`);
  }
  return gcm(
    header.fileKey,
    chunkNonce(header.nonceSeed, index),
    chunkAad(header.headerTag, index, header.chunkCount),
  ).encrypt(plaintext);
}

export function decryptChunk(header: ContentHeader, index: number, ciphertext: Uint8Array): Uint8Array {
  if (index < 0 || index >= header.chunkCount) {
    throw new FormatError(`chunk index ${index} out of range (0..${header.chunkCount - 1})`);
  }
  try {
    return gcm(
      header.fileKey,
      chunkNonce(header.nonceSeed, index),
      chunkAad(header.headerTag, index, header.chunkCount),
    ).decrypt(ciphertext);
  } catch {
    // Binding index and chunkCount into the AAD means reordering, truncation, extension, and
    // cross-file transplantation all land here rather than silently producing wrong plaintext.
    throw new IntegrityError(`the file is damaged: part ${index + 1} of ${header.chunkCount} failed its check`);
  }
}

/** One-shot encryption. For anything large, prefer {@link encryptStream}. */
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

/** Streaming encryptor for large media. Feed arbitrary-sized buffers; emits whole chunks. */
export function encryptStream(
  encKey: Uint8Array,
  vaultId: string,
  plaintextSize: number,
  chunkSize = DEFAULT_CHUNK_SIZE,
): { header: Uint8Array; update(data: Uint8Array): Uint8Array[]; finish(): Uint8Array[] } {
  const { bytes, header } = buildHeader(encKey, vaultId, plaintextSize, chunkSize);
  let buffer: Uint8Array = new Uint8Array(0);
  let index = 0;
  let consumed = 0;

  const flushFull = (): Uint8Array[] => {
    const out: Uint8Array[] = [];
    while (buffer.length >= chunkSize && index < header.chunkCount) {
      out.push(encryptChunk(header, index++, buffer.subarray(0, chunkSize)));
      // slice() rather than subarray(): keeps the buffer backed by its own ArrayBuffer, so the
      // consumed prefix is actually released instead of pinning the whole stream in memory.
      buffer = buffer.slice(chunkSize);
    }
    return out;
  };

  return {
    header: bytes,
    update(data: Uint8Array): Uint8Array[] {
      consumed += data.length;
      if (consumed > plaintextSize) {
        throw new FormatError(`stream produced more than the declared ${plaintextSize} bytes`);
      }
      buffer = concat(buffer, data);
      return flushFull();
    },
    finish(): Uint8Array[] {
      if (consumed !== plaintextSize) {
        throw new FormatError(`stream produced ${consumed} bytes, declared ${plaintextSize}`);
      }
      const out = flushFull();
      if (index < header.chunkCount) out.push(encryptChunk(header, index++, buffer));
      if (index !== header.chunkCount) throw new FormatError("chunk count mismatch at stream end");
      return out;
    },
  };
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
