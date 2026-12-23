/**
 * Getting data back out.
 *
 * An encrypted vault whose only reader is the app that wrote it is a trap, not a safe. Two exports
 * exist, and they answer different questions:
 *
 * - {@link exportVault} writes the **decrypted** contents to a ZIP. This is the "I want my files
 *   back, in a form anything can read" path — the answer to being locked out by a bug, a dead
 *   phone, or this project being abandoned.
 * - {@link createKeyBackup} writes the **manifest**: the wrapped keys and the vault id, no
 *   plaintext. This is the "the storage is fine but the manifest object is gone" path, which is the
 *   one failure that otherwise destroys a vault whose ciphertext is entirely intact.
 *
 * The ZIP is written with the store method — no compression. Encrypted media is already
 * incompressible, so deflate would spend CPU on a phone to save nothing; and store means the
 * archive can be read by hand with a hex editor if it ever comes to that.
 */

import { gcm } from "@noble/ciphers/aes.js";
import { ObscuraError, stopsTheBatch } from "./errors.ts";
import { crc32 } from "./zip.ts";
import { fromB64u, toB64u, utf8 } from "./encoding.ts";
import { deriveKekFromPassword, hkdfSha256, randomBytes } from "./kdf.ts";
import { INTERNAL_DIR, parseManifest } from "./vault.ts";
import {
  ARGON2_EXPORT,
  GCM_NONCE_LEN,
  VAULT_FORMAT,
  assertArgon2Params,
  type Argon2Params,
  type ByteSink,
  type VaultManifest,
} from "./types.ts";

const LOCAL_HEADER_SIG = 0x04034b50;
const CENTRAL_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
/** Bit 11: the name is UTF-8. Without it, non-ASCII filenames decode as cp437 mojibake. */
const FLAG_UTF8 = 0x0800;
const ZIP64_THRESHOLD = 0xffffffff;
const U16_MAX = 0xffff;

interface CentralEntry {
  name: Uint8Array;
  crc: number;
  size: number;
  offset: number;
  dosTime: number;
  dosDate: number;
  zip64: boolean;
}

/**
 * A little-endian record builder.
 *
 * Written by hand rather than with `DataView`: a photo library crosses 65,000 files without being
 * unusual, and each entry needs two headers of a dozen fields. Allocating a `Uint8Array` and a
 * `DataView` per field made a 65,600-entry archive take seven seconds to write, almost all of it in
 * DataView construction. Direct byte writes into one preallocated buffer bring the same archive
 * under half a second.
 */
class Record {
  readonly #buf: Uint8Array;
  #at = 0;

  constructor(size: number) {
    this.#buf = new Uint8Array(size);
  }

  u16(value: number): this {
    this.#buf[this.#at++] = value & 0xff;
    this.#buf[this.#at++] = (value >>> 8) & 0xff;
    return this;
  }

  u32(value: number): this {
    const v = value >>> 0;
    this.#buf[this.#at++] = v & 0xff;
    this.#buf[this.#at++] = (v >>> 8) & 0xff;
    this.#buf[this.#at++] = (v >>> 16) & 0xff;
    this.#buf[this.#at++] = (v >>> 24) & 0xff;
    return this;
  }

  /** Values are ordinary JS numbers, so this is exact to 2^53 — well past any real archive. */
  u64(value: number): this {
    return this.u32(value % 0x100000000).u32(Math.floor(value / 0x100000000));
  }

  bytes(value: Uint8Array): this {
    this.#buf.set(value, this.#at);
    this.#at += value.length;
    return this;
  }

  done(): Uint8Array {
    if (this.#at !== this.#buf.length) {
      // A short record is a corrupt archive that reads fine until the day it matters, so this is a
      // hard failure rather than a truncation.
      throw new ObscuraError(`zip record is ${this.#at} bytes, expected ${this.#buf.length}`);
    }
    return this.#buf;
  }
}

/**
 * MS-DOS timestamp, which is what ZIP carries in its headers.
 *
 * Two-second resolution and no timezone — a 1980s format detail every archive still pays. Dates
 * before 1980 are clamped rather than wrapped, because a negative year field makes some extractors
 * refuse the whole archive.
 */
function dosTimestamp(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    dosDate: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    dosTime: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
  };
}

/**
 * A store-only ZIP writer with ZIP64 where it is needed.
 *
 * Sizes and CRC are known before each entry is written, so no data descriptors are used. That costs
 * reading a large file twice — once for its checksum, once for its bytes — and buys an archive that
 * older extractors accept without argument.
 */
export class ZipWriter {
  readonly #sink: ByteSink;
  readonly #entries: CentralEntry[] = [];
  readonly #names = new Set<string>();
  #offset = 0;
  #finished = false;

  constructor(sink: ByteSink) {
    this.#sink = sink;
  }

  get bytesWritten(): number {
    return this.#offset;
  }

  get entryCount(): number {
    return this.#entries.length;
  }

  async #write(chunk: Uint8Array): Promise<void> {
    // Only await when the sink actually returns a promise. A synchronous sink — which is what an
    // in-memory export and every test use — otherwise pays a microtask turn per header, twice per
    // entry, and an archive has as many entries as the user has photos.
    const pending = this.#sink(chunk);
    if (pending) await pending;
    this.#offset += chunk.length;
  }

  /**
   * Add one file.
   *
   * Names are normalised to forward slashes and stripped of any leading slash or `..` segment:
   * a path-traversal entry in an archive is how an extractor gets talked into writing outside the
   * directory the user chose, and this writer must never be the thing that produces one.
   */
  async add(name: string, data: Uint8Array, modifiedAt: Date = new Date()): Promise<void> {
    await this.#begin(name, data.length, crc32(data), modifiedAt);
    await this.#write(data);
  }

  /**
   * Add one file whose bytes come from elsewhere, without holding it.
   *
   * `write` has to deliver exactly the bytes that `size` and `crc` were taken from. Anything else ends the
   * archive with an error: the entry is half written by then, and what follows it could not be read.
   */
  async addStream(
    name: string,
    known: { size: number; crc: number },
    write: (sink: ByteSink) => Promise<void>,
    modifiedAt: Date = new Date(),
  ): Promise<void> {
    await this.#begin(name, known.size, known.crc, modifiedAt);
    let size = 0;
    let crc = 0;
    await write((part) => {
      size += part.length;
      crc = crc32(part, crc);
      return this.#write(part);
    });
    if (size !== known.size || crc !== known.crc) {
      throw new ObscuraError(`${name} changed while it was being exported. Start the export again.`);
    }
  }

  /** Register an entry and write its header. Its bytes have to follow. */
  async #begin(name: string, size: number, crc: number, modifiedAt: Date): Promise<void> {
    if (this.#finished) throw new ObscuraError("this archive has already been finished");

    const safe = sanitiseEntryName(name);
    if (this.#names.has(safe)) throw new ObscuraError(`duplicate archive entry: ${safe}`);
    this.#names.add(safe);

    const nameBytes = utf8(safe);
    const { dosTime, dosDate } = dosTimestamp(modifiedAt);
    // ZIP64 is per-entry: an archive holding one 5 GB video and a hundred thumbnails should not
    // force every entry into the 64-bit form.
    const zip64 = size > ZIP64_THRESHOLD || this.#offset > ZIP64_THRESHOLD;

    const extraLength = zip64 ? 20 : 0;

    this.#entries.push({
      name: nameBytes,
      crc,
      size,
      offset: this.#offset,
      dosTime,
      dosDate,
      zip64,
    });

    const header = new Record(30 + nameBytes.length + extraLength)
      .u32(LOCAL_HEADER_SIG)
      .u16(zip64 ? 45 : 20)
      .u16(FLAG_UTF8)
      .u16(0) // stored
      .u16(dosTime)
      .u16(dosDate)
      .u32(crc)
      .u32(zip64 ? ZIP64_THRESHOLD : size)
      .u32(zip64 ? ZIP64_THRESHOLD : size)
      .u16(nameBytes.length)
      .u16(extraLength)
      .bytes(nameBytes);
    if (zip64) header.u16(0x0001).u16(16).u64(size).u64(size);

    await this.#write(header.done());
  }

  /** Add an explicit directory entry, so empty folders survive the round trip. */
  async addDirectory(name: string, modifiedAt: Date = new Date()): Promise<void> {
    const withSlash = name.endsWith("/") ? name : `${name}/`;
    await this.add(withSlash, new Uint8Array(0), modifiedAt);
  }

  /** Write the central directory and end-of-archive records. */
  async finish(): Promise<number> {
    if (this.#finished) throw new ObscuraError("this archive has already been finished");
    this.#finished = true;

    const centralStart = this.#offset;
    for (const entry of this.#entries) {
      const farOffset = entry.offset > ZIP64_THRESHOLD;
      const needsZip64 = entry.zip64 || farOffset;
      // Order is fixed by the spec: uncompressed, compressed, then offset — and only the fields
      // whose 32-bit slot was set to 0xffffffff may appear.
      const payloadLength = needsZip64 ? (farOffset ? 24 : 16) : 0;
      const extraLength = needsZip64 ? payloadLength + 4 : 0;

      const record = new Record(46 + entry.name.length + extraLength)
        .u32(CENTRAL_HEADER_SIG)
        .u16(45) // made by: 4.5, since any entry may carry a ZIP64 field
        .u16(needsZip64 ? 45 : 20)
        .u16(FLAG_UTF8)
        .u16(0)
        .u16(entry.dosTime)
        .u16(entry.dosDate)
        .u32(entry.crc)
        .u32(needsZip64 ? ZIP64_THRESHOLD : entry.size)
        .u32(needsZip64 ? ZIP64_THRESHOLD : entry.size)
        .u16(entry.name.length)
        .u16(extraLength)
        .u16(0) // comment length
        .u16(0) // disk number
        .u16(0) // internal attributes
        .u32(0) // external attributes
        .u32(farOffset ? ZIP64_THRESHOLD : entry.offset)
        .bytes(entry.name);
      if (needsZip64) {
        record.u16(0x0001).u16(payloadLength).u64(entry.size).u64(entry.size);
        if (farOffset) record.u64(entry.offset);
      }

      await this.#write(record.done());
    }

    const centralSize = this.#offset - centralStart;
    const needsZip64Eocd =
      this.#entries.length > U16_MAX || centralStart > ZIP64_THRESHOLD || centralSize > ZIP64_THRESHOLD;

    if (needsZip64Eocd) {
      const zip64EocdOffset = this.#offset;
      await this.#write(
        new Record(56)
          .u32(ZIP64_EOCD_SIG)
          .u64(44) // size of this record minus its first 12 bytes
          .u16(45)
          .u16(45)
          .u32(0)
          .u32(0)
          .u64(this.#entries.length)
          .u64(this.#entries.length)
          .u64(centralSize)
          .u64(centralStart)
          .done(),
      );
      await this.#write(
        new Record(20).u32(ZIP64_LOCATOR_SIG).u32(0).u64(zip64EocdOffset).u32(1).done(),
      );
    }

    const count = Math.min(this.#entries.length, U16_MAX);
    await this.#write(
      new Record(22)
        .u32(EOCD_SIG)
        .u16(0)
        .u16(0)
        .u16(count)
        .u16(count)
        .u32(Math.min(centralSize, ZIP64_THRESHOLD))
        .u32(Math.min(centralStart, ZIP64_THRESHOLD))
        .u16(0)
        .done(),
    );

    return this.#offset;
  }
}

/** Reject anything that would let an extractor write outside the chosen directory. */
export function sanitiseEntryName(name: string): string {
  const parts = name
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part !== "" && part !== "." && part !== "..");
  if (parts.length === 0) throw new ObscuraError(`archive entry has no usable name: ${name}`);
  const trailingSlash = name.endsWith("/") ? "/" : "";
  return parts.join("/") + trailingSlash;
}

// ── Vault → archive ───────────────────────────────────────────────────────────

/** The subset of {@link Vault} an export needs. Kept structural so tests can drive it directly. */
export interface ExportableVault {
  listDetailed(path?: string): Promise<{
    entries: { name: string; kind: "file" | "directory"; size?: number }[];
    unreadable: string[];
  }>;
  readFile(path: string): Promise<Uint8Array>;
  readStream(path: string, sink: ByteSink): Promise<void>;
}

/** Files up to this size are held in memory for a moment. Larger ones are read twice instead. */
const HOLD_BYTES = 16 * 1024 * 1024;

export interface ExportProgress {
  /** Vault-relative path currently being written. */
  path: string;
  filesDone: number;
  bytesDone: number;
}

export interface ExportOptions {
  /**
   * Vault-relative directory to start from. Defaults to the whole vault.
   *
   * Archive paths stay vault-relative regardless — exporting `holiday` produces
   * `holiday/2019/beach.jpg`, not `2019/beach.jpg`. Re-rooting would make two partial exports
   * impossible to tell apart once they are both sitting in a downloads folder.
   */
  root?: string;
  /** Prefix inside the archive, so an export can be dropped into a folder. */
  archivePrefix?: string;
  onProgress?: (progress: ExportProgress) => void;
  /** Abort between files. An export of a 200 GB vault must be interruptible. */
  signal?: { aborted: boolean };
}

export interface ExportSummary {
  files: number;
  directories: number;
  bytes: number;
  archiveBytes: number;
  /**
   * What did not make it, with the reason: files that do not decrypt, folders that do not open, and stored
   * names that cannot be read. An export must not stop at the first one.
   */
  failures: { path: string; reason: string }[];
}

const CANCELLED = "The export was cancelled.";

/** What the person reading an export summary needs to know about a name that does not decrypt. */
const UNREADABLE_NAME = "the name does not decrypt; usually a conflict copy made by a sync tool";

/**
 * Decrypt a whole vault into a ZIP.
 *
 * Failures are collected rather than thrown: an export is most often reached for when something is
 * already wrong, and one unreadable file must not cost the user the other nine hundred. The summary
 * says exactly which ones did not make it. The export does stop when the vault is locked or its storage
 * goes away, because then nothing after that point would make it either.
 *
 * The vault's own `.obscura` folder is left out. It holds the trash, and files the user deliberately
 * deleted do not belong in an archive they are likely to hand to someone else.
 */
export async function exportVault(
  vault: ExportableVault,
  sink: ByteSink,
  options: ExportOptions = {},
): Promise<ExportSummary> {
  const writer = new ZipWriter(sink);
  const summary: ExportSummary = {
    files: 0,
    directories: 0,
    bytes: 0,
    archiveBytes: 0,
    failures: [],
  };
  const prefix = options.archivePrefix ? `${sanitiseEntryName(options.archivePrefix)}/` : "";

  const fail = (path: string, error: unknown): void => {
    if (stopsTheBatch(error)) throw error;
    summary.failures.push({ path, reason: error instanceof Error ? error.message : "could not be read" });
  };

  const walk = async (vaultPath: string): Promise<void> => {
    let listing: Awaited<ReturnType<ExportableVault["listDetailed"]>>;
    try {
      listing = await vault.listDetailed(vaultPath);
    } catch (error) {
      fail(vaultPath || "/", error);
      return;
    }
    for (const storedName of listing.unreadable) {
      fail(vaultPath ? `${vaultPath}/${storedName}` : storedName, new ObscuraError(UNREADABLE_NAME));
    }
    for (const entry of listing.entries) {
      if (options.signal?.aborted) throw new ObscuraError(CANCELLED);
      if (vaultPath === "" && entry.name === INTERNAL_DIR) continue;

      const childPath = vaultPath ? `${vaultPath}/${entry.name}` : entry.name;
      if (entry.kind === "directory") {
        summary.directories += 1;
        await writer.addDirectory(prefix + childPath);
        await walk(childPath);
        continue;
      }

      // Read the file before anything about it goes into the archive. One that does not open is a line in the
      // summary; half of one in the middle of an archive would be the end of it.
      let data: Uint8Array | null = null;
      const known = { size: 0, crc: 0 };
      try {
        if (entry.size !== undefined && entry.size > HOLD_BYTES) {
          await vault.readStream(childPath, (part) => {
            if (options.signal?.aborted) throw new ObscuraError(CANCELLED);
            known.size += part.length;
            known.crc = crc32(part, known.crc);
          });
        } else {
          data = await vault.readFile(childPath);
          known.size = data.length;
        }
      } catch (error) {
        if (options.signal?.aborted) throw error;
        fail(childPath, error);
        continue;
      }

      const report = (bytes: number): void =>
        options.onProgress?.({ path: childPath, filesDone: summary.files, bytesDone: summary.bytes + bytes });
      if (data) {
        await writer.add(prefix + childPath, data);
      } else {
        let done = 0;
        await writer.addStream(prefix + childPath, known, (sink) =>
          vault.readStream(childPath, async (part) => {
            if (options.signal?.aborted) throw new ObscuraError(CANCELLED);
            await sink(part);
            report((done += part.length));
          }),
        );
      }
      summary.files += 1;
      summary.bytes += known.size;
      report(0);
    }
  };

  await walk(options.root ?? "");
  summary.archiveBytes = await writer.finish();
  return summary;
}

// ── Key backup ────────────────────────────────────────────────────────────────

export const KEY_BACKUP_FORMAT = "obscura-key-backup";

/**
 * How a key backup's contents are protected.
 *
 * - `none` — the manifest in the clear, exactly as it sits in the storage provider. Still no
 *   plaintext key, but the wrapped key is directly available to an offline cracker.
 * - `password` — the whole manifest sealed under a passphrase at {@link ARGON2_EXPORT} cost.
 * - `phrase` — sealed under the vault's 256-bit recovery secret. There is no password to guess.
 */
export type KeyBackupProtection = "none" | "password" | "phrase";

export interface KeyBackupFile {
  format: typeof KEY_BACKUP_FORMAT;
  version: 1 | 2;
  exportedAt: string;
  vaultId: string;
  /** Present on v1 files, and on v2 files with `protection: "none"`. */
  manifest?: VaultManifest;
  /** v2 only. The sealed manifest and the parameters needed to open it. */
  sealed?: {
    protection: Exclude<KeyBackupProtection, "none">;
    kdf: { alg: "argon2id"; m: number; t: number; p: number; salt: string } | { alg: "hkdf-sha256"; salt: string };
    nonce: string;
    ciphertext: string;
  };
  /** Plain-language description of what the holder of this file can and cannot do. */
  readme: string[];
}

/**
 * Serialise the vault manifest for offline storage.
 *
 * What this file contains is the wrapped master key — the same bytes that already sit in the
 * storage provider's copy of the manifest. It is not plaintext and not a key, but it *is* the
 * ciphertext an offline password-guessing attack would run against. Treat it like the vault
 * itself, which is exactly what the embedded readme says.
 */
export interface KeyBackupOptions {
  /** Defaults to `password` when a passphrase is supplied, `phrase` for a secret, else `none`. */
  passphrase?: string;
  /** The vault's 32-byte recovery secret — the bytes a recovery phrase decodes to. */
  recoverySecret?: Uint8Array;
  /** Cost of the outer seal. Lowered only by tests; the default is deliberately painful. */
  argon2?: Argon2Params;
  now?: Date;
}

const README_COMMON = [
  "This file restores access to an Obscura vault whose vault file (vault.obscura.json) has been lost or " +
    "damaged. It is useless without the encrypted files themselves, which stay where you keep the vault.",
  "It does NOT contain your files, your password, or your key in readable form.",
];

/** What the file says about its own use. The restore screens of all three apps do exactly this. */
const README_USE =
  "To use it: on the unlock screen of Obscura choose \"Restore from a key backup\" and open this file. " +
  "Obscura checks that it belongs to the vault in that place, or that the vault file there is missing, and " +
  "puts the vault file back. Then unlock with the password or recovery phrase that was valid when this " +
  "backup was made.";

/**
 * Serialise the vault manifest for offline storage, optionally sealed.
 *
 * ## Why this is sealed at all
 *
 * The unsealed form is the manifest exactly as it sits in the storage provider: no plaintext key,
 * but the *wrapped* key is right there, and a wrapped key is the raw material for an offline
 * password-guessing attack. There is no way to rate-limit that. A file on someone else's disk gets
 * attacked at their hardware's speed, and no counter, lockout or server slows it by one guess.
 *
 * So the only lever is the cost of a guess, and this is where it can be pulled hard. The vault's own
 * wrap has to stay interactive; a key backup is opened approximately never. Sealing it under
 * {@link ARGON2_EXPORT} — 512 MiB, memory-hard — makes each guess cost roughly eight times what a
 * guess against the vault wrap costs, on hardware that cannot parallelise its way out.
 *
 * `phrase` protection is the stronger option and the one worth recommending: the seal key comes from
 * the vault's 256-bit recovery secret, so there is no password to guess at any speed. Its cost is
 * that the backup is then only as recoverable as the phrase.
 */
export function createKeyBackup(manifest: VaultManifest, options: KeyBackupOptions = {}): string {
  if (manifest.format !== VAULT_FORMAT) {
    throw new ObscuraError(`not an ${VAULT_FORMAT} manifest`);
  }
  const now = options.now ?? new Date();

  const protection: KeyBackupProtection = options.recoverySecret
    ? "phrase"
    : options.passphrase
      ? "password"
      : "none";

  if (protection === "none") {
    const backup: KeyBackupFile = {
      format: KEY_BACKUP_FORMAT,
      version: 2,
      exportedAt: now.toISOString(),
      vaultId: manifest.vaultId,
      manifest,
      readme: [
        ...README_COMMON,
        "This copy is UNPROTECTED: it holds your master key encrypted under your vault password, " +
          "and someone with this file can guess passwords against it offline, as fast as their " +
          "hardware allows, with nothing rate-limiting them. Store it the way you would store the " +
          "vault itself.",
        "Exporting it again with a passphrase or with your recovery phrase removes that exposure.",
        README_USE,
      ],
    };
    return `${JSON.stringify(backup, null, 2)}\n`;
  }

  const salt = randomBytes(32);
  const nonce = randomBytes(GCM_NONCE_LEN);
  const plaintext = utf8(JSON.stringify(manifest));

  let key: Uint8Array;
  let kdf: NonNullable<KeyBackupFile["sealed"]>["kdf"];
  if (protection === "phrase") {
    const secret = options.recoverySecret as Uint8Array;
    if (secret.length !== 32) throw new ObscuraError("a recovery secret is 32 bytes");
    key = hkdfSha256(secret, salt, "obscura/v1/keybackup");
    kdf = { alg: "hkdf-sha256", salt: toB64u(salt) };
  } else {
    const params = options.argon2 ?? ARGON2_EXPORT;
    key = deriveKekFromPassword(options.passphrase as string, salt, params);
    kdf = { alg: "argon2id", m: params.m, t: params.t, p: params.p, salt: toB64u(salt) };
  }

  try {
    // The vault id is bound in as AAD, so a sealed backup cannot be passed off as another vault's.
    const ciphertext = gcm(key, nonce, utf8(`obscura/v1/keybackup|${manifest.vaultId}`)).encrypt(plaintext);
    const backup: KeyBackupFile = {
      format: KEY_BACKUP_FORMAT,
      version: 2,
      exportedAt: now.toISOString(),
      vaultId: manifest.vaultId,
      sealed: { protection, kdf, nonce: toB64u(nonce), ciphertext: toB64u(ciphertext) },
      readme: [
        ...README_COMMON,
        protection === "phrase"
          ? "This copy is sealed with your 24-word recovery phrase. There is no password to guess, " +
            "so it cannot be brute-forced. It is only as recoverable as that phrase."
          : "This copy is sealed with a passphrase, deliberately expensive to test: roughly half a " +
            "gigabyte of memory and several seconds per attempt, which is what makes guessing it " +
            "impractical rather than merely slow.",
        "Obscura asks for that passphrase or phrase before it can read the file.",
        README_USE,
      ],
    };
    return `${JSON.stringify(backup, null, 2)}\n`;
  } finally {
    key.fill(0);
  }
}

/** Read a key backup produced by {@link createKeyBackup}, validating enough to fail clearly. */
export function parseKeyBackup(text: string): KeyBackupFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ObscuraError("That file is not a key backup: it is not valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new ObscuraError("That file is not a key backup.");
  }
  const candidate = parsed as Partial<KeyBackupFile>;
  if (candidate.format !== KEY_BACKUP_FORMAT) {
    throw new ObscuraError("That file is not an Obscura key backup.");
  }
  // v1 files are unsealed and still readable: someone's disaster backup must not stop working
  // because the format learned to protect itself.
  if (candidate.version !== 1 && candidate.version !== 2) {
    throw new ObscuraError(`key backup version ${String(candidate.version)} is not supported`);
  }

  if (candidate.sealed) {
    const { protection, kdf, nonce, ciphertext } = candidate.sealed;
    if (protection !== "password" && protection !== "phrase") {
      throw new ObscuraError("this key backup is sealed in a way this version does not understand");
    }
    if (typeof nonce !== "string" || typeof ciphertext !== "string" || !kdf) {
      throw new ObscuraError("this key backup is sealed but incomplete");
    }
    // Checked before it reaches the KDF. This is the more exposed of the two untrusted sources for
    // Argon2 parameters — a key backup is a file people are told to save, move between machines,
    // and open — and an unbounded `m` here means a file that kills the app that opens it.
    if (kdf.alg === "argon2id") {
      try {
        assertArgon2Params(kdf as unknown as Argon2Params, "this key backup");
      } catch (error) {
        throw new ObscuraError(error instanceof Error ? error.message : "bad Argon2 parameters");
      }
    }
    return candidate as KeyBackupFile;
  }

  const manifest = candidate.manifest;
  if (!manifest || manifest.format !== VAULT_FORMAT || !Array.isArray(manifest.keyWraps)) {
    throw new ObscuraError("this key backup does not contain a usable vault manifest");
  }
  if (manifest.keyWraps.length === 0) {
    throw new ObscuraError("This key backup contains no unlock methods, so it cannot open anything.");
  }
  // The unsealed path used to hand this manifest straight back while the sealed path validated
  // what it decrypted — the weaker file getting the weaker checking, which is backwards. An
  // unsealed backup is plaintext JSON that anyone can edit, so it earns *more* scrutiny, not less.
  try {
    parseManifest(utf8(JSON.stringify(manifest)));
  } catch (error) {
    throw new ObscuraError(
      `this key backup's vault manifest is not usable: ${
        error instanceof Error ? error.message : "unreadable"
      }`,
    );
  }
  return candidate as KeyBackupFile;
}

/** True when opening this backup needs a passphrase or the recovery phrase. */
export function keyBackupIsSealed(backup: KeyBackupFile): boolean {
  return Boolean(backup.sealed);
}

/**
 * Recover the manifest from a key backup.
 *
 * Failures are deliberately indistinguishable: a wrong passphrase, a wrong recovery phrase, and a
 * corrupted file all raise the same error. Telling them apart would hand an attacker a free oracle
 * on a file they are already attacking offline.
 */
export function openKeyBackup(
  backup: KeyBackupFile,
  credentials: { passphrase?: string; recoverySecret?: Uint8Array } = {},
): VaultManifest {
  if (!backup.sealed) {
    if (!backup.manifest) throw new ObscuraError("this key backup contains no manifest");
    // Validated here as well as in `parseKeyBackup`, because this function is reachable with a
    // manifest that never passed through the parser — and it is the one that hands the result to
    // callers who will unlock with it.
    return parseManifest(utf8(JSON.stringify(backup.manifest)));
  }

  const { kdf, nonce, ciphertext } = backup.sealed;
  let key: Uint8Array;
  if (kdf.alg === "hkdf-sha256") {
    const secret = credentials.recoverySecret;
    if (!secret) throw new ObscuraError("this key backup needs your recovery phrase");
    key = hkdfSha256(secret, fromB64u(kdf.salt), "obscura/v1/keybackup");
  } else {
    const passphrase = credentials.passphrase;
    if (passphrase === undefined) throw new ObscuraError("this key backup needs its passphrase");
    // Cost comes from the file, not from this build: a backup written at 512 MiB must still open on
    // a client whose default has since changed. Within bounds, though — "whatever the file says"
    // was how a hostile backup could make opening it allocate four gigabytes.
    try {
      assertArgon2Params(kdf as unknown as Argon2Params, "this key backup");
    } catch (error) {
      // Everything this module raises is an ObscuraError; callers catch that and show the message.
      // A bare RangeError escaping here would reach a UI as an unhandled crash instead.
      throw new ObscuraError(error instanceof Error ? error.message : "bad Argon2 parameters");
    }
    key = deriveKekFromPassword(passphrase, fromB64u(kdf.salt), kdf);
  }

  try {
    const plaintext = gcm(key, fromB64u(nonce), utf8(`obscura/v1/keybackup|${backup.vaultId}`)).decrypt(
      fromB64u(ciphertext),
    );
    return parseManifest(plaintext);
  } catch (error) {
    if (error instanceof ObscuraError) throw error;
    throw new ObscuraError("That did not open the key backup. The passphrase or phrase is wrong, or the file is damaged.");
  } finally {
    key.fill(0);
  }
}
