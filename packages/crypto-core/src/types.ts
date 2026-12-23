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

/**
 * Suffix of the hashed aliases written by the withdrawn §7.3 name-shortening.
 *
 * Nothing writes these any more. It survives as a constant so `fsck` can recognise and report an
 * object left behind by an earlier build: the shortening produced an alias that `kindOf` does not
 * classify as a vault entry, so those files are invisible to every listing and would otherwise be
 * unfindable rather than merely awkward.
 */
export const SHORTENED_NAME_SUFFIX = ".obs.s";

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

/**
 * Cost parameters this build will accept from a file it did not write.
 *
 * Argon2 parameters arrive from two places that are **not trusted**: the vault manifest, which is
 * plaintext JSON sitting in the user's storage folder where anyone who can write to that folder can
 * edit it, and a key backup, which is a file users are explicitly invited to receive and open.
 * Both were passed straight to the KDF.
 *
 * **The ceiling is the security property.** Cost scales linearly with `m` and there was no upper
 * bound, so `m: 4194304` made every unlock attempt allocate four gigabytes — measured here at 343 ms
 * for the 64 MiB default against 4.9 s at 1 GiB, and a phone is killed long before that. That is a
 * permanent denial of access to your own vault, installable by anyone who can touch the folder. For
 * a tool whose job is keeping your photos, being locked out of them is the harm, not a nuisance.
 *
 * **The floor is only a sanity check, and deliberately so.** The first version of this bounded `m`
 * below at 8 MiB on the theory that a cheap wrap is a weak wrap. It is — but refusing to *read* one
 * defends against nobody. An attacker who rewrites the manifest to `m: 8` does not weaken the wrap,
 * they break it: the KEK no longer derives, so unlock simply fails. And a weak wrap cannot be
 * introduced by a hostile manifest either, because `changePassword` derives fresh parameters rather
 * than inheriting the ones it finds. Choosing a cheap profile is a decision only the code creating a
 * vault can make, and that decision belongs to whoever passes `params` — the library's job there is
 * to default to something sound, which ARGON2_DEFAULT does.
 *
 * So the floor rejects what is *invalid* rather than what is weak: zero, negative, and non-integer
 * values, which crash or degenerate the KDF rather than merely making it fast. `m: 8` is the Argon2
 * specification's own minimum.
 */
export const ARGON2_LIMITS = {
  /** Argon2's own minimum, 8 KiB per lane. Below this the KDF is not merely fast, it is invalid. */
  minM: 8,
  /** 1 GiB. Twice the export profile, and well past what any phone survives. */
  maxM: 1048576,
  minT: 1,
  maxT: 16,
  minP: 1,
  /** Parallelism above this buys an attacker with many cores more than it buys the owner. */
  maxP: 4,
} as const;

/**
 * Validate Argon2 parameters read from an untrusted file.
 *
 * `label` names the file so the failure says which one to look at — being told a number is out of
 * range without being told where it came from is not an actionable error.
 */
export function assertArgon2Params(params: Argon2Params, label: string): Argon2Params {
  const check = (value: unknown, name: string, min: number, max: number): void => {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new RangeError(
        `${label} declares an out-of-range Argon2 ${name}: ${String(value)} (allowed ${min} to ${max})`,
      );
    }
  };
  check(params.m, "memory", ARGON2_LIMITS.minM, ARGON2_LIMITS.maxM);
  check(params.t, "iteration count", ARGON2_LIMITS.minT, ARGON2_LIMITS.maxT);
  check(params.p, "parallelism", ARGON2_LIMITS.minP, ARGON2_LIMITS.maxP);
  return params;
}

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
  /** Plaintext size in bytes. Absent for folders, and when the backend does not list sizes. */
  size?: number;
  /** When the storage last changed the object, in epoch milliseconds. The format itself keeps no dates. */
  modifiedAt?: number;
}

/** Bytes that arrive piece by piece, in whatever sizes suit the source. */
export type ByteStream = AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

/** Where bytes go. Returning a promise lets the receiver slow the sender down. */
export type ByteSink = (chunk: Uint8Array) => void | Promise<void>;

/** One stored object as a backend lists it. */
export interface StoredObject {
  path: string;
  /** Stored size in bytes, which is the ciphertext size. */
  size?: number;
  /** Epoch milliseconds. */
  modifiedAt?: number;
}

/**
 * A storage target. Anything that can do these five operations can back a vault.
 *
 * What every implementation owes its callers, checked by one conformance suite in `test/backends.test.ts`:
 *
 *  - **Absent and failed are different answers.** `stat` gives `null` and `get` throws `NotFoundError` only
 *    when the object is known not to be there. Anything else that goes wrong throws something else. A vault
 *    is created when its manifest is absent, so "could not tell" read as "absent" destroys a vault.
 *  - **`put` is all or nothing.** The old object or the new one, never half of either, and on disk rather
 *    than in a cache by the time the promise resolves.
 *  - **A storage root that is gone is an error** (`StorageUnavailableError`), never an empty listing, and it
 *    is never created again on the side.
 */
export interface StorageBackend {
  readonly kind: string;
  put(path: string, data: Uint8Array): Promise<void>;
  /** `range` is an inclusive byte range over the stored object. */
  get(path: string, range?: { start: number; end: number }): Promise<Uint8Array>;
  /**
   * Every object below `prefix`, at any depth, as full paths. `prefix` is `""` for the whole store or ends
   * in a slash. Leftovers of an interrupted `put` are not listed.
   */
  list(prefix: string): Promise<string[]>;
  /** Succeeds when the object was not there in the first place. */
  delete(path: string): Promise<void>;
  stat(path: string): Promise<{ size: number } | null>;

  /** Optional: the same as `list` with sizes and dates, where the store has them at no extra cost. */
  listObjects?(prefix: string): Promise<StoredObject[]>;

  /**
   * Optional: `put` from a source of known length, without holding the object in memory. `size` is exact.
   *
   * All or nothing, like `put`, and that includes the source: when it throws, nothing is stored and the error
   * is passed on. The object becomes visible only after the source has finished, because a vault that was
   * locked half way through says so at the very end. Use `putStream` in `backend.ts`, which falls back to
   * `put` for a store without this.
   */
  putStream?(path: string, size: number, source: ByteStream): Promise<void>;

  /**
   * Optional: store an object only if there is none at this path, however close another device comes. Answers
   * false, having stored nothing, when there is one.
   *
   * Without it a caller looks first and writes second, and replaces what somebody stored in between. Between
   * tabs a lock prevents that; between devices only the store itself can.
   */
  create?(path: string, size: number, source: ByteStream): Promise<boolean>;

  /**
   * Optional, for a store that keeps earlier versions of an object by itself: delete them. Answers how many
   * are left all the same.
   */
  dropHistory?(path: string): Promise<number>;

  /**
   * Optional: relocate an object without moving its bytes.
   *
   * Optional because not every store can do it, and the fallback (download, re-upload, delete) is
   * correct everywhere. But the difference is not cosmetic — trashing a 4 GB video should be a
   * metadata change, not 8 GB of transfer on someone's phone plan. Drive, the local filesystem, and
   * the in-memory backend can all do it natively; implement it wherever the store allows.
   *
   * Must be atomic-or-throw: a failure has to leave `from` intact rather than losing both. A store that can
   * tell throws `NameTakenError` when there is something at `to`.
   */
  move?(from: string, to: string): Promise<void>;
}
