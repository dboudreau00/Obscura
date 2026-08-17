/**
 * Filename and directory-path encryption. See docs/CRYPTO-SPEC.md §6–§7.
 *
 * Names are encrypted *deterministically* — the same name in the same directory must always produce
 * the same ciphertext, or lookup would require decrypting every entry. Deterministic encryption with
 * an ordinary AEAD would be a nonce-reuse catastrophe, so this uses AES-GCM-SIV (RFC 8452), which is
 * built to be nonce-misuse-resistant. The residual leak is exactly the intended minimum: an observer
 * learns that two identical names in one directory are identical, and nothing else.
 */

import { gcmsiv } from "@noble/ciphers/aes.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { FormatError, IntegrityError } from "./errors.ts";
import { concat, fromB64u, fromUtf8, toB64u, toBase32, utf8 } from "./encoding.ts";
import { randomBytes } from "./kdf.ts";
import {
  ENCRYPTED_DIR_SUFFIX,
  ENCRYPTED_NAME_SUFFIX,
  GCM_NONCE_LEN,
  MAX_STORED_NAME_BYTES,
  type MasterKeyLike,
} from "./types.ts";

/** The root directory's ID is the empty string; every other is 128 random bits. */
export const ROOT_DIR_ID = "";

export function newDirectoryId(): string {
  return toB64u(randomBytes(16));
}

/**
 * Per-directory nonce for name encryption.
 *
 * Deriving it from the directory ID means the same filename in two directories encrypts differently,
 * so names cannot be correlated across the tree.
 */
function filenameNonce(macKey: Uint8Array, dirId: string): Uint8Array {
  return hmac(sha256, macKey, concat(utf8("obscura/v1/fnonce"), utf8(dirId))).slice(0, GCM_NONCE_LEN);
}

export type EntryKind = "file" | "directory";

export function suffixFor(kind: EntryKind): string {
  return kind === "directory" ? ENCRYPTED_DIR_SUFFIX : ENCRYPTED_NAME_SUFFIX;
}

/** Classify a stored object name, or `null` if it is not a vault entry (e.g. a `.dir` marker). */
export function kindOf(storedName: string): EntryKind | null {
  if (storedName.endsWith(ENCRYPTED_DIR_SUFFIX)) return "directory";
  if (storedName.endsWith(ENCRYPTED_NAME_SUFFIX)) return "file";
  return null;
}

export function encryptName(
  key: MasterKeyLike,
  dirId: string,
  name: string,
  kind: EntryKind = "file",
): string {
  if (name.length === 0) throw new FormatError("name must not be empty");
  if (name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
    throw new FormatError(`illegal name: ${name}`);
  }
  const sealed = gcmsiv(key.filenameKey, filenameNonce(key.macKey, dirId), utf8(dirId)).encrypt(
    utf8(name),
  );
  return toB64u(sealed) + suffixFor(kind);
}

export function decryptName(key: MasterKeyLike, dirId: string, storedName: string): string {
  const kind = kindOf(storedName);
  if (kind === null) throw new FormatError(`not an encrypted name: ${storedName}`);
  const body = storedName.slice(0, -suffixFor(kind).length);
  try {
    return fromUtf8(
      gcmsiv(key.filenameKey, filenameNonce(key.macKey, dirId), utf8(dirId)).decrypt(fromB64u(body)),
    );
  } catch {
    throw new IntegrityError("filename failed authentication — wrong key or tampered entry");
  }
}

/** True when the encrypted name would exceed the backend's filename limit and needs shortening. */
export function needsShortening(storedName: string): boolean {
  return utf8(storedName).length > MAX_STORED_NAME_BYTES;
}

/** Deterministic short alias for an over-long encrypted name (spec §7.3). */
export function shortenName(storedName: string): string {
  return toBase32(sha256(utf8(storedName)).slice(0, 20)) + ".obs.s";
}

/**
 * Physical path of a directory, derived only from its ID.
 *
 * This is the flattening trick: because location depends on the ID rather than the path, folder
 * nesting and path depth are invisible to the storage provider, and moving a subtree is a
 * metadata-only operation. The two-character fan-out stops any single physical directory from
 * accumulating an unreasonable number of children.
 */
export function directoryPath(macKey: Uint8Array, dirId: string): string {
  const hash = toBase32(
    hmac(sha256, macKey, concat(utf8("obscura/v1/dir"), utf8(dirId))).slice(0, 20),
  );
  return `d/${hash.slice(0, 2)}/${hash.slice(2)}`;
}

export function filePath(macKey: Uint8Array, dirId: string, storedName: string): string {
  const name = needsShortening(storedName) ? shortenName(storedName) : storedName;
  return `${directoryPath(macKey, dirId)}/${name}`;
}
