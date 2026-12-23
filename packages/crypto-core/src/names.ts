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
  GCM_TAG_LEN,
  MAX_STORED_NAME_BYTES,
  SHORTENED_NAME_SUFFIX,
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

/**
 * Reject a name that cannot round-trip through the vault.
 *
 * Shared by the writer and the reader. The reader checks too, because `encryptName` guarding the
 * write path only constrains names *this* implementation produced: a vault shared with someone
 * running a modified client, or written by a future implementation, can hand `decryptName` anything
 * at all. A name containing a separator would then flow into an export archive or an extraction
 * path, and being the component that produced it is not a position worth being in.
 */
function assertUsableName(name: string): void {
  if (name.length === 0) throw new FormatError("name must not be empty");
  if (name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
    throw new FormatError(`"${name}" cannot be used as a name.`);
  }
  // A NUL terminates the string in most filesystem APIs, so "report.pdf\0.exe" is one name here and
  // a different one to the thing that eventually writes it.
  if (name.includes("\0")) throw new FormatError("name must not contain a NUL byte");
}

/**
 * Longest plaintext name that fits, in UTF-8 bytes, for this entry kind.
 *
 * Computed rather than hardcoded so it stays true if the suffixes or the backend limit move.
 * Directories get one byte less than files, because `.obsd` is one character longer than `.obs`.
 */
export function maxNameBytes(kind: EntryKind): number {
  const overhead = suffixFor(kind).length;
  // storedName = b64u(name || gcmsivTag(16)) || suffix, and unpadded b64u is ceil(n * 4 / 3).
  const b64uBudget = MAX_STORED_NAME_BYTES - overhead;
  return Math.floor((b64uBudget * 3) / 4) - GCM_TAG_LEN;
}

/**
 * Refuse a name the vault could not store, before anything is written on its behalf.
 *
 * Separate from {@link encryptName} so that a path can be checked as a whole first: finding out about the
 * last segment after the folders above it were created leaves empty folders behind.
 */
export function assertStorableName(name: string, kind: EntryKind = "file"): Uint8Array {
  assertUsableName(name);

  // Bounded here rather than shortened. Spec §7.3 describes a `.c9s`-style alias with the full name
  // in a sibling object; the alias half was implemented and the sibling half was not, so an
  // over-long name was written to an object that `list` does not recognise as a vault entry — the
  // file was stored, and readable by exact path, but invisible to the browser, to fsck, and to
  // vault export, which quietly omitted it while reporting no failure. Refusing the write is the
  // honest behaviour until §7.3 is implemented in all three implementations.
  const limit = maxNameBytes(kind);
  const nameBytes = utf8(name);
  if (nameBytes.length > limit) {
    throw new FormatError(
      `The name is too long (${nameBytes.length} bytes, and ${limit} is the most). Shorten it and try again.`,
    );
  }
  return nameBytes;
}

export function encryptName(
  key: MasterKeyLike,
  dirId: string,
  name: string,
  kind: EntryKind = "file",
): string {
  const nameBytes = assertStorableName(name, kind);
  const sealed = gcmsiv(key.filenameKey, filenameNonce(key.macKey, dirId), utf8(dirId)).encrypt(
    nameBytes,
  );
  return toB64u(sealed) + suffixFor(kind);
}

export function decryptName(key: MasterKeyLike, dirId: string, storedName: string): string {
  const kind = kindOf(storedName);
  if (kind === null) throw new FormatError(`not an encrypted name: ${storedName}`);
  const body = storedName.slice(0, -suffixFor(kind).length);

  // Outside the `try`: a vault that was locked in the meantime is not a damaged name.
  const cipher = gcmsiv(key.filenameKey, filenameNonce(key.macKey, dirId), utf8(dirId));
  let name: string;
  try {
    name = fromUtf8(cipher.decrypt(fromB64u(body)));
  } catch {
    throw new IntegrityError("the name does not decrypt with this vault's key");
  }

  // Authenticated is not the same as safe. The tag proves the name was written by someone holding
  // the key, which in a vault shared with another person is not the same as "by this code".
  assertUsableName(name);
  return name;
}

/** Attempts before {@link freeName} gives up. Far past any real clash, and it bounds a broken `taken`. */
const MAX_NAME_ATTEMPTS = 9999;

/**
 * The name to store a file under when `wanted` may already be in use: `photo.jpg`, `photo (2).jpg`, …
 *
 * Replacing the existing file is never the answer. Two cameras both write `IMG_0001.jpg`, and in a
 * vault nobody else can read there is no copy to fall back on. Spec §7.4 fixes the scheme so that a
 * clash resolves to the same name on every device; `vectors/freename.json` pins it.
 */
export function freeName(wanted: string, taken: (name: string) => boolean): string {
  if (!taken(wanted)) return wanted;

  // A leading dot starts a hidden name, not an extension: `.bashrc` becomes `.bashrc (2)`.
  const dot = wanted.lastIndexOf(".");
  let stem = dot > 0 ? wanted.slice(0, dot) : wanted;
  let extension = dot > 0 ? wanted.slice(dot) : "";

  const limit = maxNameBytes("file");
  const longestSuffix = ` (${MAX_NAME_ATTEMPTS})`.length;
  if (utf8(extension).length + longestSuffix >= limit) {
    stem = wanted;
    extension = "";
  }

  for (let n = 2; n <= MAX_NAME_ATTEMPTS; n++) {
    const tail = ` (${n})${extension}`;
    const budget = limit - utf8(tail).length;
    // Trimmed by code point, so an emoji is dropped whole rather than cut into a broken half.
    const points = [...stem];
    while (utf8(points.join("")).length > budget) points.pop();
    const candidate = points.join("") + tail;
    if (!taken(candidate)) return candidate;
  }
  throw new FormatError(`no free name left for ${wanted}`);
}

/** True when the encrypted name would exceed the backend's filename limit. */
export function tooLongForBackend(storedName: string): boolean {
  return utf8(storedName).length > MAX_STORED_NAME_BYTES;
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
  // This used to substitute a hashed alias (spec §7.3) for an over-long name. The alias was
  // unreachable — `kindOf` does not classify a `.obs.s` object as a vault entry, so `list` skipped
  // it and the file became invisible to every caller that enumerates rather than guesses a path.
  // `encryptName` now refuses the name up front; this stays as a backstop so no future caller can
  // reintroduce an object nothing can find.
  if (tooLongForBackend(storedName)) {
    throw new FormatError(
      `encrypted name is ${utf8(storedName).length} bytes, over the ${MAX_STORED_NAME_BYTES}-byte ` +
        "backend limit; it should have been rejected when the name was encrypted",
    );
  }
  return `${directoryPath(macKey, dirId)}/${storedName}`;
}

/**
 * True for the hashed-alias objects the withdrawn §7.3 shortening used to write.
 *
 * Only fsck needs this, and only to *report* them: a vault written by an earlier build may contain
 * files parked under one of these names, and they are unreachable by any listing. Naming them is
 * what makes recovering them possible.
 */
export function isOrphanedShortName(storedName: string): boolean {
  return storedName.endsWith(SHORTENED_NAME_SUFFIX);
}
