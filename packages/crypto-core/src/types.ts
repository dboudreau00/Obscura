/** Shared types for the OBSCURA-1 vault format. See docs/CRYPTO-SPEC.md. */

export const VAULT_FORMAT = "OBSCURA-1";
export const FORMAT_VERSION = 1;

/** Fixed 8-byte file magic: ASCII "OBSCURA1". */
export const MAGIC = Uint8Array.from([0x4f, 0x42, 0x53, 0x43, 0x55, 0x52, 0x41, 0x31]);

export const MASTER_KEY_LEN = 64;
export const SUBKEY_LEN = 32;
export const GCM_NONCE_LEN = 12;
export const GCM_TAG_LEN = 16;
export const NONCE_SEED_LEN = 8;
export const HEADER_LEN = 92;
export const DEFAULT_CHUNK_SIZE = 262144; // 256 KiB
/** Suffix for an encrypted regular-file object. */
export const ENCRYPTED_NAME_SUFFIX = ".obs";
/**
 * Suffix for an encrypted directory pointer.
 *
 * Files and directories are distinguished by suffix rather than by inspecting decrypted content:
 * the alternative (guessing from the plaintext) is both slower and ambiguous, since a small file
 * can look exactly like a directory ID.
 */
export const ENCRYPTED_DIR_SUFFIX = ".obsd";
export const MAX_STORED_NAME_BYTES = 250;

/** The subset of an unlocked master key that name/path derivation needs. */
export interface MasterKeyLike {
  readonly encKey: Uint8Array;
  readonly macKey: Uint8Array;
  readonly filenameKey: Uint8Array;
}

export type WrapType = "password" | "passkey" | "device" | "recovery";

export type KdfParams =
  | { alg: "argon2id"; m: number; t: number; p: number; salt: string }
  | { alg: "hkdf-sha256"; salt: string; credentialId?: string }
  | { alg: "raw"; salt: string; keyAlias?: string };

export interface KeyWrap {
  id: string;
  type: WrapType;
  label: string;
  kdf: KdfParams;
  /** base64url, 12 bytes */
  nonce: string;
  /** base64url, 80 bytes (64-byte master key + 16-byte GCM tag) */
  ciphertext: string;
  createdAt: string;
}

export interface VaultManifest {
  format: typeof VAULT_FORMAT;
  version: number;
  vaultId: string;
  createdAt: string;
  content: { chunkSize: number };
  keyWraps: KeyWrap[];
}

/** Argon2id cost parameters. Recorded per wrap so a phone-created vault still opens on the web. */
export interface Argon2Params {
  /** Memory in KiB. */
  m: number;
  /** Iterations. */
  t: number;
  /** Parallelism. */
  p: number;
}

/** Desktop/web default: 64 MiB. */
export const ARGON2_DEFAULT: Argon2Params = { m: 65536, t: 3, p: 1 };
/** Reduced profile for memory-constrained Android devices. Never downgrade an existing wrap to this. */
export const ARGON2_MOBILE: Argon2Params = { m: 32768, t: 4, p: 1 };

/**
 * Export profile: 512 MiB, deliberately painful.
 *
 * Used only for a key backup, and the reasoning is worth stating because it is the whole answer to
 * "rate limit the key file".
 *
 * **An offline file cannot be rate limited.** Once someone has a copy, they attack it at whatever
 * speed their hardware allows, and no counter, lockout or server can slow that by a single guess.
 * The only lever that exists is the cost of one guess.
 *
 * The vault's own wrap has to stay interactive — nobody accepts a ten-second unlock every time they
 * open their photos, so it sits at 64 MiB. A key backup has the opposite profile: it is opened
 * approximately never, under duress, once. Spending several seconds and half a gigabyte per attempt
 * there costs the owner nothing they will notice and costs an attacker roughly 8× the memory and
 * time per guess compared to the vault wrap — and Argon2id's cost is memory-hard, so it is GPU and
 * ASIC hostile in a way iteration counts alone are not.
 *
 * The parallelism stays at 1 on purpose: raising it lets an attacker with many cores recover some of
 * that cost, and the point here is to be expensive rather than fast.
 */
export const ARGON2_EXPORT: Argon2Params = { m: 524288, t: 4, p: 1 };

/** Parsed content-header fields. `fileKey` is secret — do not log or serialise. */
export interface ContentHeader {
  fileKey: Uint8Array;
  nonceSeed: Uint8Array;
  plaintextSize: number;
  chunkSize: number;
  chunkCount: number;
  /** Final 16 bytes of the header ciphertext; bound into every chunk's AAD. */
  headerTag: Uint8Array;
}

export interface DirEntry {
  /** Decrypted name as the user sees it. */
  name: string;
  /** Name as stored in the backend, including the `.obs` suffix. */
  storedName: string;
  kind: "file" | "directory";
}

/** A storage target. Anything that can do these five operations can back a bucket. */
export interface StorageBackend {
  readonly kind: string;
  put(path: string, data: Uint8Array): Promise<void>;
  /** `range` is an inclusive byte range over the stored object. */
  get(path: string, range?: { start: number; end: number }): Promise<Uint8Array>;
  list(prefix: string): Promise<string[]>;
  delete(path: string): Promise<void>;
  stat(path: string): Promise<{ size: number } | null>;

  /**
   * Optional: relocate an object without moving its bytes.
   *
   * Optional because not every store can do it, and the fallback (download, re-upload, delete) is
   * correct everywhere. But the difference is not cosmetic — trashing a 4 GB video should be a
   * metadata change, not 8 GB of transfer on someone's phone plan. Drive, the local filesystem, and
   * the in-memory backend can all do it natively; implement it wherever the store allows.
   *
   * Must be atomic-or-throw: a failure has to leave `from` intact rather than losing both.
   */
  move?(from: string, to: string): Promise<void>;
}
