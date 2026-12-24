/**
 * High-level vault operations: create, unlock, and read/write files by virtual path.
 *
 * This is the layer the Android app and the web console both target. Everything below it is format
 * detail; everything above it is UI.
 */

import { createObject, moveObject, putStream } from "./backend.ts";
import {
  ciphertextSizeOf,
  contentRange,
  decryptChunk,
  openContent,
  openStream,
  parseHeader,
  plaintextSizeOf,
  sealContent,
  sealStream,
} from "./content.ts";
import {
  FormatError,
  LockedError,
  NameTakenError,
  NewerVersionError,
  NotFoundError,
  ObscuraError,
  VaultExistsError,
  isAboutTheObject,
} from "./errors.ts";
import { concat, fromUtf8, timingSafeEqual, toB64u, utf8 } from "./encoding.ts";
import { randomBytes } from "./kdf.ts";
import { addPasskeyWrap, changePassword, removeWrap, resetPassword, rotateRecoveryCode } from "./keyring.ts";
import {
  MasterKey,
  createPasswordWrap,
  createRecoveryWrap,
  unlockWithPassword,
  unlockWithRecovery,
} from "./masterkey.ts";
import {
  ROOT_DIR_ID,
  assertStorableName,
  decryptName,
  directoryPath,
  encryptName,
  filePath,
  freeName,
  kindOf,
  newDirectoryId,
} from "./names.ts";
import {
  DEFAULT_CHUNK_SIZE,
  FORMAT_VERSION,
  GCM_TAG_LEN,
  HEADER_LEN,
  VAULT_FORMAT,
  assertArgon2Params,
  type Argon2Params,
  type ByteSink,
  type ByteStream,
  type ContentHeader,
  type DirEntry,
  type KeyWrap,
  type StorageBackend,
  type StoredObject,
  type VaultManifest,
} from "./types.ts";

export const MANIFEST_PATH = "vault.obscura.json";

/** Everything else a vault stores sits below this prefix, whatever other files share the folder. */
export const OBJECTS_PREFIX = "d/";

/** Folder records that a walk reads side by side. More would only wait for each other in the browser's storage. */
const RECORDS_AT_ONCE = 6;

/** Null for a record that is damaged or gone. Anything else means that the storage did not answer. */
function unlessItIsTheObject(error: unknown): null {
  if (isAboutTheObject(error)) return null;
  throw error;
}

/** The vault's own bookkeeping: trash, import state, media index. Never shown among the user's files. */
export const INTERNAL_DIR = ".obscura";

/** What to do when the name a file should get is already in use. Spec §7.4. */
export type IfExists = "fail" | "replace" | "rename";

/** How often a free name may turn out to be taken before that is reported instead of looked at again. */
const MAX_RACES = 10;

export function splitPath(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

/** Split a path to a file or folder into its parent segments and its own name. */
function splitLast(path: string): { parent: string[]; name: string } {
  const segments = splitPath(path);
  const name = segments.pop();
  if (name === undefined) throw new ObscuraError("a name is required");
  return { parent: segments, name };
}

/**
 * Smallest and largest chunk sizes a manifest may ask for.
 *
 * The manifest is **unauthenticated** — it is plaintext JSON sitting in the user's Drive, so anyone
 * who can write to that folder can edit it. Every field read from it is therefore hostile input
 * until checked. A chunk size of 0 hangs the encryptor in a loop that never advances; a chunk size
 * of 2^31 makes the first write allocate until the tab dies. Neither is exotic — they are what you
 * get from a truncated or half-written file, let alone a deliberate one.
 *
 * The *content* header carries its own authenticated chunk size, so a tampered manifest cannot make
 * an existing file decrypt wrongly; it can only affect files written afterwards.
 */
const MIN_MANIFEST_CHUNK_SIZE = 1024;
const MAX_MANIFEST_CHUNK_SIZE = 64 * 1024 * 1024;

/**
 * Parse and validate a vault manifest.
 *
 * Every failure mode collapses to `FormatError`. Nothing here may throw a `SyntaxError` or a
 * `TypeError` out to the caller: the apps show unlock failures to a user, and "Unexpected token }
 * in JSON at position 41" is both useless to them and a hint to anyone probing the vault.
 */
export function parseManifest(raw: Uint8Array): VaultManifest {
  let text: string;
  try {
    text = fromUtf8(raw);
  } catch {
    throw new FormatError("vault manifest is not valid UTF-8");
  }

  let root: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    root = parsed as Record<string, unknown>;
  } catch {
    throw new FormatError("vault manifest is not valid JSON");
  }

  if (root.format !== VAULT_FORMAT) {
    throw new FormatError(`unsupported vault format: ${String(root.format)}`);
  }
  if (typeof root.version !== "number" || !Number.isInteger(root.version) || root.version < 1) {
    throw new FormatError("vault manifest has no usable version");
  }
  // Opening it anyway would mean writing old-format data into it. Spec §4.1.
  if (root.version > FORMAT_VERSION) throw new NewerVersionError();
  if (typeof root.vaultId !== "string" || root.vaultId.length === 0 || root.vaultId.length > 256) {
    // vaultId goes into the header AAD, so a non-string would fail much later and much less clearly.
    throw new FormatError("vault manifest has no usable vault id");
  }

  const content = root.content as { chunkSize?: unknown } | undefined;
  const chunkSize = content?.chunkSize;
  if (
    typeof chunkSize !== "number" ||
    !Number.isInteger(chunkSize) ||
    chunkSize < MIN_MANIFEST_CHUNK_SIZE ||
    chunkSize > MAX_MANIFEST_CHUNK_SIZE
  ) {
    throw new FormatError(`vault manifest declares an implausible chunk size: ${String(chunkSize)}`);
  }

  if (!Array.isArray(root.keyWraps) || root.keyWraps.length === 0) {
    throw new FormatError("vault manifest has no key wraps");
  }
  for (const wrap of root.keyWraps as unknown[]) {
    if (typeof wrap !== "object" || wrap === null) throw new FormatError("malformed key wrap");
    const { id, type, nonce, ciphertext, kdf } = wrap as Record<string, unknown>;
    if (typeof id !== "string" || typeof type !== "string") {
      throw new FormatError("key wrap is missing an id or type");
    }
    if (typeof nonce !== "string" || typeof ciphertext !== "string") {
      throw new FormatError(`key wrap ${id} is missing its nonce or ciphertext`);
    }
    if (typeof kdf !== "object" || kdf === null || typeof (kdf as { alg?: unknown }).alg !== "string") {
      throw new FormatError(`key wrap ${id} has no key-derivation parameters`);
    }
    // The cost parameters are as hostile as the chunk size above, and were the one field here going
    // straight to the KDF unchecked. An unbounded `m` is a permanent lockout written by anyone who
    // can edit this file; an `m` of 8 is a password that falls in minutes.
    if ((kdf as { alg: string }).alg === "argon2id") {
      try {
        assertArgon2Params(kdf as unknown as Argon2Params, "vault manifest");
      } catch (error) {
        throw new FormatError(error instanceof Error ? error.message : "bad Argon2 parameters");
      }
    }
  }

  return root as unknown as VaultManifest;
}

/**
 * Build a manifest again from the wrapped keys alone, for a vault whose manifest is lost while a server still has
 * a copy of its wraps.
 *
 * Nothing here is taken on trust. The wraps are checked like any other manifest, and each is bound to this vault
 * id, so wraps of another vault do not open anything. The chunk size only matters for files that are stored from
 * now on: every existing file says its own.
 */
export function manifestFromWraps(vaultId: string, keyWraps: KeyWrap[]): VaultManifest {
  const dates = keyWraps.map((wrap) => wrap?.createdAt).filter((date) => typeof date === "string");
  return parseManifest(
    utf8(
      JSON.stringify({
        format: VAULT_FORMAT,
        version: FORMAT_VERSION,
        vaultId,
        createdAt: dates.sort()[0] ?? new Date().toISOString(),
        content: { chunkSize: DEFAULT_CHUNK_SIZE },
        keyWraps,
      }),
    ),
  );
}

export interface CreateVaultResult {
  vault: Vault;
  manifest: VaultManifest;
  /** Show this to the user exactly once, then discard it. Nobody can recover it later. */
  recoveryCode: Uint8Array;
}

/** What a storage location holds, as far as opening or creating a vault there is concerned. */
export type VaultLocation =
  | { state: "empty" }
  | { state: "vault"; manifest: VaultManifest }
  /** Encrypted files without the vault file that opens them. Only a key backup helps. */
  | { state: "orphaned" }
  | { state: "damaged"; reason: string }
  | { state: "newer" };

export interface Listing {
  entries: DirEntry[];
  /**
   * Stored names in this folder that do not decrypt, usually the conflict copies a sync tool leaves behind.
   * They are not the vault's files, but someone should be told that they are there.
   */
  unreadable: string[];
}

export class Vault {
  readonly masterKey: MasterKey;
  readonly backend: StorageBackend;
  #manifest: VaultManifest;

  /**
   * Folders being opened or created right now, by pointer path.
   *
   * Creating a folder is "look, then write a pointer with a new random id". Two writes into the same new
   * folder both looked, both wrote, and the second pointer replaced the first: whatever the first one had
   * stored was out of reach for good, with every write reported as a success.
   */
  readonly #openingFolder = new Map<string, Promise<string>>();
  /** Folder records that a walk has read. */
  readonly #records = new Map<string, { modifiedAt: number | undefined; dirId: string }>();
  /** Objects being written or moved into place right now, so that two writes cannot settle on one name. */
  readonly #claimed = new Set<string>();
  /** Tail of the queue of manifest changes. Each one starts from what the one before it stored. */
  #manifestQueue: Promise<unknown> = Promise.resolve();

  private constructor(manifest: VaultManifest, masterKey: MasterKey, backend: StorageBackend) {
    this.#manifest = manifest;
    this.masterKey = masterKey;
    this.backend = backend;
  }

  /** The manifest as last read or written. See {@link refreshManifest} before showing or copying it. */
  get manifest(): VaultManifest {
    return this.#manifest;
  }

  get vaultId(): string {
    return this.#manifest.vaultId;
  }

  get chunkSize(): number {
    return this.#manifest.content.chunkSize;
  }

  // ── opening and creating ────────────────────────────────────────────────────

  /**
   * Look at a location before offering to create or unlock anything there.
   *
   * A storage failure throws. It is never an answer of "empty": creating a vault on the strength of a check
   * that failed replaces the one that could not be seen.
   */
  static async inspect(backend: StorageBackend): Promise<VaultLocation> {
    let raw: Uint8Array;
    try {
      raw = await backend.get(MANIFEST_PATH);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      return (await backend.list(OBJECTS_PREFIX)).length > 0 ? { state: "orphaned" } : { state: "empty" };
    }
    try {
      return { state: "vault", manifest: parseManifest(raw) };
    } catch (error) {
      if (error instanceof NewerVersionError) return { state: "newer" };
      if (error instanceof FormatError) return { state: "damaged", reason: error.message };
      throw error;
    }
  }

  /**
   * Create a new vault in `backend`, writing its manifest.
   *
   * A password wrap and a recovery wrap are always created — the spec requires both, because a
   * vault with a single unlock path is one forgotten password away from total loss.
   *
   * Refuses a location that holds a vault. The manifest has the only wrapped copies of the key, so writing
   * a new one over it makes every file there unreadable, and neither the old password nor the old recovery
   * phrase helps afterwards.
   */
  static async create(
    backend: StorageBackend,
    password: string,
    options: { chunkSize?: number; argon2?: Argon2Params } = {},
  ): Promise<CreateVaultResult> {
    const found = await Vault.inspect(backend);
    if (found.state === "orphaned") {
      throw new VaultExistsError(
        "This place holds encrypted files whose vault file is missing. Restore it from a key backup, or choose an empty place.",
      );
    }
    if (found.state === "damaged") {
      throw new VaultExistsError("There is a damaged vault file here. Restore it from a key backup, or choose another place.");
    }
    if (found.state !== "empty") throw new VaultExistsError();

    const vaultId = `vlt_${toB64u(randomBytes(12))}`;
    const masterKey = MasterKey.generate();

    const passwordWrap = createPasswordWrap(masterKey, vaultId, password, { params: options.argon2 });
    const { wrap: recoveryWrap, recoverySecret } = createRecoveryWrap(masterKey, vaultId);

    const manifest: VaultManifest = {
      format: VAULT_FORMAT,
      version: FORMAT_VERSION,
      vaultId,
      createdAt: new Date().toISOString(),
      content: { chunkSize: options.chunkSize ?? DEFAULT_CHUNK_SIZE },
      keyWraps: [passwordWrap, recoveryWrap],
    };

    await Vault.storeManifest(backend, manifest, true);
    const vault = new Vault(manifest, masterKey, backend);
    await vault.ensureMarker(ROOT_DIR_ID);
    return { vault, manifest, recoveryCode: recoverySecret };
  }

  static async readManifest(backend: StorageBackend): Promise<VaultManifest> {
    return parseManifest(await backend.get(MANIFEST_PATH));
  }

  static async unlockWithPassword(backend: StorageBackend, password: string): Promise<Vault> {
    const manifest = await Vault.readManifest(backend);
    const wrap = manifest.keyWraps.find((w) => w.type === "password");
    if (!wrap) throw new ObscuraError("this vault has no password");
    return new Vault(manifest, unlockWithPassword(wrap, manifest.vaultId, password), backend);
  }

  static async unlockWithRecovery(
    backend: StorageBackend,
    recoverySecret: Uint8Array,
  ): Promise<Vault> {
    const manifest = await Vault.readManifest(backend);
    const wrap = manifest.keyWraps.find((w) => w.type === "recovery");
    if (!wrap) throw new ObscuraError("this vault has no recovery phrase");
    return new Vault(manifest, unlockWithRecovery(wrap, manifest.vaultId, recoverySecret), backend);
  }

  /** Attach an already-unwrapped master key (e.g. after a biometric or passkey unlock). */
  static attach(manifest: VaultManifest, masterKey: MasterKey, backend: StorageBackend): Vault {
    return new Vault(manifest, masterKey, backend);
  }

  lock(): void {
    this.masterKey.destroy();
    this.#records.clear();
  }

  // ── the manifest ────────────────────────────────────────────────────────────

  /**
   * Write a manifest and prove that it landed.
   *
   * Deliberately validates before writing. The manifest is the one object that, if written malformed, locks
   * the user out of everything: refusing to store one we would not accept back is cheaper than any recovery
   * path. Reading it back afterwards is what tells "saved" from "sent".
   */
  private static async storeManifest(backend: StorageBackend, manifest: VaultManifest, isNew = false): Promise<void> {
    const serialised = utf8(JSON.stringify(manifest, null, 2));
    parseManifest(serialised);
    if (!isNew) await backend.put(MANIFEST_PATH, serialised);
    else if (!(await createObject(backend, MANIFEST_PATH, serialised.length, [serialised]))) throw new VaultExistsError();
    if (!timingSafeEqual(await backend.get(MANIFEST_PATH), serialised)) {
      throw new ObscuraError("The vault file in storage is not the one just saved. Check it before you lock the vault.");
    }
  }

  /** Read the manifest as it is stored now and use it from here on. */
  async refreshManifest(): Promise<VaultManifest> {
    const stored = await Vault.readManifest(this.backend);
    if (stored.vaultId !== this.vaultId) {
      throw new ObscuraError("There is a different vault in this place now. Nothing was changed.");
    }
    this.#manifest = stored;
    return stored;
  }

  /**
   * Change the key wraps: a new password, a new recovery phrase, a passkey added or revoked.
   *
   * `change` gets the manifest **as stored now**. Building on the copy read at unlock undid whatever had
   * changed since: a new recovery phrase brought the previous, possibly leaked password back, and a second
   * tab or device did the same to the first. Spec §4.1.
   *
   * This cannot help with two devices writing in the same instant; the last one wins, as it does for every
   * file. A caller that has a lock shared between tabs should hold it around this.
   */
  async updateManifest(
    change: (stored: VaultManifest) => VaultManifest | Promise<VaultManifest>,
  ): Promise<VaultManifest> {
    const run = this.#manifestQueue.then(async () => {
      const next = await change(await this.refreshManifest());
      if (next.vaultId !== this.vaultId) {
        throw new ObscuraError("refusing to write a manifest belonging to a different vault");
      }
      this.masterKey.assertLive();
      await Vault.storeManifest(this.backend, next);
      this.#manifest = next;
      return next;
    });
    this.#manifestQueue = run.catch(() => {});
    return run;
  }

  /**
   * Replace the password. Needs the current one, however the vault was unlocked; see `changePassword`.
   *
   * Like the two below, this answers with `true` when the storage provider may still keep a version of the
   * vault file from before, which whatever was just revoked still opens.
   */
  async changePassword(current: string, next: string, options: { params?: Argon2Params } = {}): Promise<boolean> {
    return this.replacePassword(next, (manifest) => changePassword(manifest, current, next, options));
  }

  /** The same for a password that was forgotten; see `resetPassword`. */
  async resetPassword(recoverySecret: Uint8Array, next: string, options: { params?: Argon2Params } = {}): Promise<boolean> {
    return this.replacePassword(next, (manifest) => resetPassword(manifest, recoverySecret, next, options));
  }

  private async replacePassword(next: string, change: (manifest: VaultManifest) => VaultManifest): Promise<boolean> {
    const stored = await this.updateManifest(change);
    const wrap = stored.keyWraps.find((candidate) => candidate.type === "password") as KeyWrap;
    unlockWithPassword(wrap, this.vaultId, next).destroy();
    return this.forgetOldManifests();
  }

  /** Issue a new recovery phrase. The one before it stops working. */
  async replaceRecovery(): Promise<{ recoverySecret: Uint8Array; oldVersionsRemain: boolean }> {
    let recoverySecret = new Uint8Array(0) as Uint8Array;
    const stored = await this.updateManifest((manifest) => {
      const rotated = rotateRecoveryCode(manifest, this.masterKey);
      recoverySecret = rotated.recoverySecret;
      return rotated.manifest;
    });
    const wrap = stored.keyWraps.find((candidate) => candidate.type === "recovery") as KeyWrap;
    unlockWithRecovery(wrap, this.vaultId, recoverySecret).destroy();
    return { recoverySecret, oldVersionsRemain: await this.forgetOldManifests() };
  }

  /** Take away one way of unlocking. Never the last one; see `removeWrap`. */
  async revokeWrap(wrapId: string): Promise<boolean> {
    await this.updateManifest((manifest) => removeWrap(manifest, wrapId));
    return this.forgetOldManifests();
  }

  /** Let a passkey unlock this vault, next to the password. */
  async addPasskey(prfOutput: Uint8Array, credentialId: string, label?: string): Promise<void> {
    await this.updateManifest((manifest) =>
      addPasskeyWrap(manifest, this.masterKey, prfOutput, credentialId, label),
    );
  }

  /**
   * Delete the earlier versions of the vault file that the storage provider keeps by itself.
   *
   * Only after a change is stored and known to work: the versions before it are opened by exactly what was
   * just revoked, and they are also the only way back should something be wrong with the new one. The change
   * itself stands even if this fails, so a failure is an answer and not an error.
   */
  private async forgetOldManifests(): Promise<boolean> {
    if (!this.backend.dropHistory) return false;
    try {
      return (await this.backend.dropHistory(MANIFEST_PATH)) > 0;
    } catch {
      return true;
    }
  }

  /**
   * Put the manifest from a key backup back in place, so that the vault can be unlocked again.
   *
   * Never over a different vault. Over the same vault only with `replaceExisting`, which means that the person
   * was asked: a backup brings back the passwords and phrases that were valid when it was made.
   */
  static async restoreManifest(
    backend: StorageBackend,
    manifest: VaultManifest,
    options: { replaceExisting?: boolean } = {},
  ): Promise<void> {
    const found = await Vault.inspect(backend);
    if (found.state === "newer") throw new NewerVersionError();
    if (found.state === "vault") {
      if (found.manifest.vaultId !== manifest.vaultId) {
        throw new VaultExistsError("This place holds a different vault than the key backup. Nothing was changed.");
      }
      if (!options.replaceExisting) {
        throw new VaultExistsError("This vault has a vault file already, so nothing was changed. Try to unlock it first.");
      }
    }
    await Vault.storeManifest(backend, manifest);
  }

  /**
   * True when the files in this place belong to this vault.
   *
   * Asked after a key backup was opened: a restored manifest unlocks just as well in the wrong folder, where
   * it shows an empty vault to someone who is looking for their files.
   */
  async ownsStoredFiles(): Promise<boolean> {
    return (await this.backend.stat(this.markerOf(ROOT_DIR_ID))) !== null;
  }

  // ── folders ─────────────────────────────────────────────────────────────────

  private markerOf(dirId: string): string {
    return `${directoryPath(this.masterKey.macKey, dirId)}/.dir`;
  }

  private fileObject(dirId: string, name: string): string {
    return filePath(this.masterKey.macKey, dirId, encryptName(this.masterKey, dirId, name));
  }

  private folderPointer(parentDirId: string, name: string): string {
    return filePath(this.masterKey.macKey, parentDirId, encryptName(this.masterKey, parentDirId, name, "directory"));
  }

  private async ensureMarker(dirId: string): Promise<void> {
    // Backends are object stores with no real directories, so a marker keeps an empty directory
    // addressable and lets `list` distinguish "empty" from "absent".
    const marker = this.markerOf(dirId);
    if (!(await this.backend.stat(marker))) await this.storeNew(marker, await this.seal(utf8(dirId)));
  }

  /** The directory id a pointer holds, or null when there is no such folder. */
  private async folderIdAt(pointer: string): Promise<string | null> {
    let raw: Uint8Array;
    try {
      raw = await this.backend.get(pointer);
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
    return fromUtf8(await this.orLocked(openContent(this.masterKey.encKey, this.vaultId, raw)));
  }

  /** Store a folder pointer and answer with the id that is in storage afterwards, whoever put it there. */
  private async storePointer(pointer: string, dirId: string): Promise<string> {
    await this.storeNew(pointer, await this.seal(utf8(dirId)));
    // Another device may have created the same folder a moment ago. Its pointer is the one everyone will
    // read, so that is the folder to write into.
    const stored = await this.folderIdAt(pointer);
    if (stored === null) throw new ObscuraError("The folder could not be read back after it was created. Try again.");
    return stored;
  }

  private async openFolder(parentDirId: string, name: string, create: boolean): Promise<string> {
    const pointer = this.folderPointer(parentDirId, name);
    if (!create) {
      const dirId = await this.folderIdAt(pointer);
      if (dirId === null) throw new NotFoundError(`no such folder: ${name}`);
      return dirId;
    }
    let opening = this.#openingFolder.get(pointer);
    if (!opening) {
      opening = (async () => {
        const existing = await this.folderIdAt(pointer);
        if (existing !== null) return existing;
        const dirId = await this.storePointer(pointer, newDirectoryId());
        await this.ensureMarker(dirId);
        return dirId;
      })().finally(() => this.#openingFolder.delete(pointer));
      this.#openingFolder.set(pointer, opening);
    }
    return opening;
  }

  private async openPath(segments: string[], create: boolean): Promise<string> {
    // Every name first, so that a path that cannot be stored does not leave half of its folders behind.
    if (create) for (const name of segments) assertStorableName(name, "directory");
    let dirId = ROOT_DIR_ID;
    for (const name of segments) dirId = await this.openFolder(dirId, name, create);
    return dirId;
  }

  async mkdirp(path: string): Promise<string> {
    return this.openPath(splitPath(path), true);
  }

  /**
   * Recreate the marker object for an existing directory.
   *
   * Separate from `mkdirp` because the two do genuinely different things: `mkdirp` creates missing
   * *pointers* on the way down and only writes a marker for directories it just created, so it will
   * happily walk past a folder whose pointer exists but whose marker was lost. That is exactly the
   * case fsck repairs, and the reason a plain `mkdirp` call did not fix it.
   */
  async ensureDirectoryMarker(path: string): Promise<void> {
    await this.ensureMarker(await this.openPath(splitPath(path), false));
  }

  /**
   * Rename or move a folder with everything in it.
   *
   * Only the pointer changes: what is inside is addressed by directory id, not by path. The new pointer is
   * written and read back before the old one goes, so an interruption leaves the folder under both names
   * and never under neither.
   */
  async moveFolder(from: string, to: string): Promise<void> {
    const source = splitLast(from);
    const target = splitLast(to);
    const fromSegments = [...source.parent, source.name];
    const toSegments = [...target.parent, target.name];
    if (toSegments.length > fromSegments.length && fromSegments.every((name, i) => name === toSegments[i])) {
      throw new ObscuraError("A folder cannot be moved into itself.");
    }
    assertStorableName(target.name, "directory");

    const oldPointer = this.folderPointer(await this.openPath(source.parent, false), source.name);
    const dirId = await this.folderIdAt(oldPointer);
    if (dirId === null) throw new NotFoundError(`no such folder: ${from}`);

    const newPointer = this.folderPointer(await this.openPath(target.parent, true), target.name);
    if (newPointer === oldPointer) return;
    if ((await this.folderIdAt(newPointer)) !== null || this.#openingFolder.has(newPointer)) {
      throw new NameTakenError(target.name);
    }
    const moving = this.storePointer(newPointer, dirId).finally(() => this.#openingFolder.delete(newPointer));
    this.#openingFolder.set(newPointer, moving);
    if ((await moving) !== dirId) throw new NameTakenError(target.name);
    await this.backend.delete(oldPointer);
  }

  /**
   * Remove an empty folder.
   *
   * Refuses anything else, entries that cannot be read included. Without its pointer the content of a folder
   * is out of reach, so a caller that means to delete a full one moves the files to the trash first; see
   * `trashFolder`.
   */
  async removeFolder(path: string): Promise<void> {
    const { parent, name } = splitLast(path);
    const pointer = this.folderPointer(await this.openPath(parent, false), name);
    const dirId = await this.folderIdAt(pointer);
    if (dirId === null) throw new NotFoundError(`no such folder: ${path}`);
    const { entries, unreadable } = await this.listFolder(dirId);
    if (entries.length + unreadable.length > 0) throw new ObscuraError(`${path} is not empty.`);
    // The marker first: a pointer without a marker is an empty folder that can be deleted again, a marker
    // without a pointer is debris nothing cleans up.
    await this.backend.delete(this.markerOf(dirId));
    await this.backend.delete(pointer);
  }

  // ── files ───────────────────────────────────────────────────────────────────

  private seal(plaintext: Uint8Array): Promise<Uint8Array> {
    return sealContent(this.masterKey.encKey, this.vaultId, plaintext, this.chunkSize);
  }

  /**
   * Store a sealed object where there is none, unless the vault was locked in the meantime. False when there
   * is one after all.
   *
   * The check comes last on purpose. A write that outlives the lock has to store nothing at all, and the
   * accessors only protect the moments a key is read.
   */
  private async storeNew(objectPath: string, sealed: Uint8Array): Promise<boolean> {
    this.masterKey.assertLive();
    return createObject(this.backend, objectPath, sealed.length, [sealed]);
  }

  /**
   * The stored form of a file that is still being read.
   *
   * The key is fetched when the first bytes are asked for, not when this is called: a backend may do a lot
   * before that, and a header sealed after the lock would be sealed with zeros. The check after the last
   * chunk is what keeps the object from becoming visible; the one before each chunk only saves the work.
   */
  private async *sealed(size: number, source: ByteStream): AsyncGenerator<Uint8Array, void, undefined> {
    for await (const part of sealStream(this.masterKey.encKey, this.vaultId, size, source, this.chunkSize)) {
      this.masterKey.assertLive();
      yield part;
    }
    this.masterKey.assertLive();
  }

  private async locate(path: string): Promise<string> {
    const { parent, name } = splitLast(path);
    return this.fileObject(await this.openPath(parent, false), name);
  }

  /** `get` on the object behind a path, with the path in the error rather than the stored name. */
  private async fetch(path: string, range?: { start: number; end: number }): Promise<Uint8Array> {
    try {
      return await this.backend.get(await this.locate(path), range);
    } catch (error) {
      if (error instanceof NotFoundError) throw new NotFoundError(`no such file: ${path}`);
      throw error;
    }
  }

  /**
   * Settle on the object a file lands on, and hold that name until `release`.
   *
   * Two uploads of `IMG_0001.jpg` at the same moment both find the name free; whichever claims it first
   * keeps it and the other gets the next one.
   */
  private async claim(
    dirId: string,
    wanted: string,
    ifExists: IfExists,
  ): Promise<{ name: string; objectPath: string; release: () => void }> {
    let name = wanted;
    let objectPath = this.fileObject(dirId, name);
    if (ifExists !== "replace") {
      const stored = await this.backend.stat(objectPath);
      if (stored || this.#claimed.has(objectPath)) {
        if (ifExists === "fail") throw new NameTakenError(wanted);
        const taken = new Set((await this.listFolder(dirId)).entries.map((entry) => entry.name)).add(wanted);
        name = freeName(wanted, (c) => taken.has(c) || this.#claimed.has(this.fileObject(dirId, c)));
        objectPath = this.fileObject(dirId, name);
      }
    }
    // No `await` between the last look at `#claimed` and this line, or two callers could pass it together.
    this.#claimed.add(objectPath);
    return { name, objectPath, release: () => this.#claimed.delete(objectPath) };
  }

  /**
   * Store a file. Answers with the path it was stored under.
   *
   * A name that is in use is refused unless the caller says otherwise. Replacing used to be the silent
   * default, and in a vault only one person can read, the file that was replaced is gone for good.
   */
  async writeFile(path: string, plaintext: Uint8Array, ifExists: IfExists = "fail"): Promise<string> {
    const { parent, name } = splitLast(path);
    assertStorableName(name);
    const dirId = await this.openPath(parent, true);
    const sealed = await this.seal(plaintext);
    for (let attempt = 1; ; attempt++) {
      const claimed = await this.claim(dirId, name, ifExists);
      try {
        if (ifExists === "replace") {
          this.masterKey.assertLive();
          await this.backend.put(claimed.objectPath, sealed);
          return [...parent, claimed.name].join("/");
        }
        if (await this.storeNew(claimed.objectPath, sealed)) return [...parent, claimed.name].join("/");
      } finally {
        claimed.release();
      }
      // Free a moment ago and taken now, by another device. The next look finds it.
      if (ifExists === "fail" || attempt === MAX_RACES) throw new NameTakenError(name);
    }
  }

  /**
   * Store a file from a source of known length, so that its size does not matter for memory.
   *
   * A source that ends early or runs long stores nothing. The size is in the file's header, which is written
   * first and authenticated, so there is no repairing it afterwards.
   *
   * With `"rename"` this can still fail because the name is taken: when another device took it while the file
   * was on its way. The source is used up by then, so trying again is for whoever can read it a second time.
   */
  async writeStream(path: string, size: number, source: ByteStream, ifExists: IfExists = "fail"): Promise<string> {
    const { parent, name } = splitLast(path);
    assertStorableName(name);
    const claimed = await this.claim(await this.openPath(parent, true), name, ifExists);
    try {
      const storedSize = ciphertextSizeOf(size, this.chunkSize);
      const sealed = this.sealed(size, source);
      if (ifExists === "replace") await putStream(this.backend, claimed.objectPath, storedSize, sealed);
      else if (!(await createObject(this.backend, claimed.objectPath, storedSize, sealed))) {
        throw new NameTakenError(claimed.name);
      }
    } finally {
      claimed.release();
    }
    return [...parent, claimed.name].join("/");
  }

  async readFile(path: string): Promise<Uint8Array> {
    const raw = await this.fetch(path);
    return this.orLocked(openContent(this.masterKey.encKey, this.vaultId, raw));
  }

  /**
   * Decrypt a file into `sink`, piece by piece.
   *
   * Every piece is authentic when it arrives. Whether the file is complete only shows at the end, so when
   * this throws the receiver must not keep what it has.
   */
  async readStream(path: string, sink: ByteSink): Promise<void> {
    try {
      await this.openAt(await this.locate(path), sink);
    } catch (error) {
      if (error instanceof NotFoundError) throw new NotFoundError(`no such file: ${path}`);
      throw error;
    }
  }

  private async openAt(objectPath: string, sink: ByteSink): Promise<void> {
    const range = (start: number, end: number) => this.backend.get(objectPath, { start, end });
    const read = async (): Promise<void> => {
      for await (const part of openStream(this.masterKey.encKey, this.vaultId, range)) {
        this.masterKey.assertLive();
        await sink(part);
      }
    };
    await this.orLocked(read());
  }

  /**
   * A file that does not open because the vault was locked half way through is not a damaged file, and must
   * not be reported as one.
   */
  private async orLocked<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      this.masterKey.assertLive();
      throw error;
    }
  }

  /**
   * Read part of a file without fetching the rest. A range past the end gives what there is, down to nothing.
   */
  async readRange(path: string, start: number, length: number): Promise<Uint8Array> {
    const header = await this.headerOf(path);
    const range = contentRange(start, length, header);
    if (range.lastChunk < range.firstChunk) return new Uint8Array(0);
    const sealed = await this.fetch(path, { start: range.start, end: range.end });
    const parts: Uint8Array[] = [];
    const step = header.chunkSize + GCM_TAG_LEN;
    for (let i = range.firstChunk; i <= range.lastChunk; i++) {
      const at = (i - range.firstChunk) * step;
      parts.push(decryptChunk(header, i, sealed.subarray(at, Math.min(at + step, sealed.length))));
    }
    return concat(...parts).slice(range.skip, range.skip + length);
  }

  /**
   * Whether a file exists, without downloading it.
   *
   * Returns false for a path whose parent directory is missing, rather than throwing: callers ask
   * this to decide whether to write, and "the folder isn't there yet" is not an error for them.
   */
  async exists(path: string): Promise<boolean> {
    try {
      return (await this.backend.stat(await this.locate(path))) !== null;
    } catch (error) {
      if (error instanceof NotFoundError) return false;
      throw error;
    }
  }

  /**
   * Destroy a file. Irreversible.
   *
   * `permanent` is required rather than defaulted, so every call site has to state which one it
   * means. Application code should almost always be calling `moveToTrash` (see trash.ts) instead —
   * in an end-to-end encrypted vault there is no support ticket that undoes this.
   */
  async deleteFile(path: string, options: { permanent: true }): Promise<void> {
    void options;
    await this.backend.delete(await this.locate(path));
  }

  /**
   * Relocate a file within the vault. Answers with the path it ended up at.
   *
   * Both the source and destination stored names are derived from their *parent directory ids*, so
   * a move is not a rename of one object — it is a different name in a different place. The bytes
   * are untouched; only the object's identity changes, which is why this is cheap even for video.
   *
   * A target name that is in use is refused, or with `"rename"` gives way to the next free one. There is no
   * way to ask for the file in the way to be replaced.
   */
  async moveFile(from: string, to: string, ifExists: "fail" | "rename" = "fail"): Promise<string> {
    const { parent, name } = splitLast(to);
    assertStorableName(name);
    const source = await this.locate(from);
    // Before the target's folders are created: a move that cannot happen should leave nothing behind.
    if (!(await this.backend.stat(source))) throw new NotFoundError(`no such file: ${from}`);

    const dirId = await this.openPath(parent, true);
    if (this.fileObject(dirId, name) === source) return [...parent, name].join("/");
    for (let attempt = 1; ; attempt++) {
      const claimed = await this.claim(dirId, name, ifExists);
      try {
        this.masterKey.assertLive();
        await moveObject(this.backend, source, claimed.objectPath);
        return [...parent, claimed.name].join("/");
      } catch (error) {
        // From the store, about a name nobody can read: somebody else was faster.
        if (!(error instanceof NameTakenError)) throw error;
        if (ifExists === "fail" || attempt === MAX_RACES) throw new NameTakenError(name);
      } finally {
        claimed.release();
      }
    }
  }

  /** Parsed content header, without downloading the body. */
  async headerOf(path: string): Promise<ContentHeader> {
    const bytes = await this.fetch(path, { start: 0, end: HEADER_LEN - 1 });
    return parseHeader(this.masterKey.encKey, this.vaultId, bytes);
  }

  /** Plaintext size without downloading the file — reads only the 92-byte header. */
  async sizeOf(path: string): Promise<number> {
    return (await this.headerOf(path)).plaintextSize;
  }

  /**
   * The readable entries of a folder, and the stored names that are not.
   *
   * One conflict copy left by a sync tool used to make the whole folder unopenable and stop an export. Its
   * name does not decrypt, so it is set aside and counted instead. Spec §7.5.
   */
  async listDetailed(path = ""): Promise<Listing> {
    return this.listFolder(await this.openPath(splitPath(path), false));
  }

  async list(path = ""): Promise<DirEntry[]> {
    return (await this.listDetailed(path)).entries;
  }

  /**
   * Every folder with what is in it, each after the folder it is in. From the top, or from one folder down.
   *
   * From the top, the store is listed once instead of folder by folder. In any case the record of each folder is read
   * once instead of all of them from the top for every folder. On Google Drive that is the difference between a few
   * requests and hundreds.
   *
   * The vault's own folder is left out. So is a folder whose record is damaged, with what is in it, as {@link fsck} is
   * there to say what is wrong. Folders that lead back to one above them, which only a doctored vault has, are visited
   * once.
   */
  async *walk(from = ""): AsyncGenerator<{ path: string } & Listing> {
    const byFolder = new Map<string, StoredObject[]>();
    const atOnce = from === "" && this.backend.listObjects !== undefined;
    if (atOnce && this.backend.listObjects) {
      for (const object of await this.backend.listObjects(OBJECTS_PREFIX)) {
        const folder = object.path.slice(0, object.path.lastIndexOf("/") + 1);
        const objects = byFolder.get(folder);
        if (objects) objects.push(object);
        else byFolder.set(folder, [object]);
      }
    }

    const start = await this.openPath(splitPath(from), false);
    const visited = new Set([start]);
    const queue = [{ path: from, dirId: start }];
    // Grows while it is read.
    for (const { path, dirId } of queue) {
      const prefix = `${directoryPath(this.masterKey.macKey, dirId)}/`;
      const listing = atOnce ? this.decode(dirId, prefix, byFolder.get(prefix) ?? []) : await this.listFolder(dirId);
      if (path === "") listing.entries = listing.entries.filter((entry) => entry.name !== INTERNAL_DIR);
      yield { path, ...listing };

      const folders = listing.entries.filter((entry) => entry.kind === "directory");
      for (let i = 0; i < folders.length; i += RECORDS_AT_ONCE) {
        const some = folders.slice(i, i + RECORDS_AT_ONCE);
        const ids = await Promise.all(some.map((entry) => this.recordOnce(prefix + entry.storedName, entry.modifiedAt)));
        for (const [n, { name }] of some.entries()) {
          const childId = ids[n];
          if (!childId || visited.has(childId)) continue;
          visited.add(childId);
          queue.push({ path: path ? `${path}/${name}` : name, dirId: childId });
        }
      }
    }
  }

  /** Where a folder's record leads, null when it is damaged. Read once for as long as the store says it is the same. */
  private async recordOnce(objectPath: string, modifiedAt: number | undefined): Promise<string | null> {
    const known = this.#records.get(objectPath);
    if (known && modifiedAt !== undefined && known.modifiedAt === modifiedAt) return known.dirId;
    const dirId = await this.readPointerAt(objectPath).catch(unlessItIsTheObject);
    if (dirId !== null) this.#records.set(objectPath, { modifiedAt, dirId });
    return dirId;
  }

  private async listFolder(dirId: string): Promise<Listing> {
    const prefix = `${directoryPath(this.masterKey.macKey, dirId)}/`;
    const stored: StoredObject[] = this.backend.listObjects
      ? await this.backend.listObjects(prefix)
      : (await this.backend.list(prefix)).map((objectPath) => ({ path: objectPath }));
    return this.decode(dirId, prefix, stored);
  }

  /** What the objects of one folder are called and how large they are. */
  private decode(dirId: string, prefix: string, stored: StoredObject[]): Listing {
    const entries: DirEntry[] = [];
    const unreadable: string[] = [];
    for (const object of stored) {
      const storedName = object.path.slice(prefix.length);
      if (storedName.includes("/")) continue; // some other program's folder; ours have no subfolders
      const kind = kindOf(storedName); // null for `.dir` markers and anything foreign
      if (kind === null) continue;
      let name: string;
      try {
        name = decryptName(this.masterKey, dirId, storedName);
      } catch (error) {
        if (error instanceof LockedError) throw error;
        unreadable.push(storedName);
        continue;
      }
      const entry: DirEntry = { name, storedName, kind };
      if (object.modifiedAt !== undefined) entry.modifiedAt = object.modifiedAt;
      if (kind === "file" && object.size !== undefined) {
        const size = this.plaintextSizeFrom(object.size);
        if (size !== null) entry.size = size;
      }
      entries.push(entry);
    }
    // Code-point order, NOT localeCompare. Collation depends on the host locale and ICU version, so
    // localeCompare would have the browser and the phone return the same directory in different
    // orders — and Kotlin's sortedBy is ordinal, so they genuinely disagreed until this was pinned.
    // Presentation order is a UI concern; the vault layer owes callers determinism instead.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { entries, unreadable: unreadable.sort() };
  }

  /** Plaintext size from the stored size alone, or null for an object that cannot be a whole file. */
  private plaintextSizeFrom(storedSize: number): number | null {
    try {
      return plaintextSizeOf(storedSize, this.chunkSize);
    } catch {
      return null;
    }
  }

  // ── introspection, for fsck and for tooling ─────────────────────────────────
  //
  // These expose the layer *below* the virtual path API. Ordinary callers should never need them;
  // an integrity checker does, because its whole job is to compare the encrypted tree against the
  // physical objects and it cannot do that through an interface that assumes both agree.

  /** Decrypt a stored object name back to its plaintext name. Throws if it is not ours. */
  decryptStoredName(dirId: string, storedName: string): string {
    return decryptName(this.masterKey, dirId, storedName);
  }

  /** Follow a directory pointer to the child directory id it contains. */
  async readPointerAt(objectPath: string): Promise<string> {
    const dirId = await this.folderIdAt(objectPath);
    if (dirId === null) throw new NotFoundError(`no such object: ${objectPath}`);
    return dirId;
  }

  /** Parsed header of the object at a physical path. */
  async headerAt(objectPath: string): Promise<ContentHeader> {
    const bytes = await this.backend.get(objectPath, { start: 0, end: HEADER_LEN - 1 });
    return parseHeader(this.masterKey.encKey, this.vaultId, bytes);
  }

  /** Fetch and authenticate every byte of the object at a physical path. */
  async verifyAt(objectPath: string): Promise<void> {
    await this.openAt(objectPath, () => {});
  }
}
