/**
 * High-level vault operations: create, unlock, and read/write files by virtual path.
 *
 * This is the layer the Android app and the web console both target. Everything below it is format
 * detail; everything above it is UI.
 */

import { moveObject } from "./backend.ts";
import { ciphertextSizeOf, decryptContent, encryptContent, parseHeader } from "./content.ts";
import { FormatError, NotFoundError, ObscuraError } from "./errors.ts";
import { toB64u, utf8, fromUtf8 } from "./encoding.ts";
import { randomBytes } from "./kdf.ts";
import {
  MasterKey,
  createPasswordWrap,
  createRecoveryWrap,
  unlockWithPassword,
  unlockWithRecovery,
} from "./masterkey.ts";
import {
  ROOT_DIR_ID,
  decryptName,
  directoryPath,
  encryptName,
  filePath,
  kindOf,
  newDirectoryId,
} from "./names.ts";
import {
  DEFAULT_CHUNK_SIZE,
  FORMAT_VERSION,
  HEADER_LEN,
  VAULT_FORMAT,
  assertArgon2Params,
  type Argon2Params,
  type ContentHeader,
  type DirEntry,
  type StorageBackend,
  type VaultManifest,
} from "./types.ts";

export const MANIFEST_PATH = "vault.obscura.json";

function splitPath(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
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

export interface CreateVaultResult {
  vault: Vault;
  manifest: VaultManifest;
  /** Show this to the user exactly once, then discard it. Nobody can recover it later. */
  recoveryCode: Uint8Array;
}

export class Vault {
  readonly manifest: VaultManifest;
  readonly masterKey: MasterKey;
  readonly backend: StorageBackend;

  private constructor(manifest: VaultManifest, masterKey: MasterKey, backend: StorageBackend) {
    this.manifest = manifest;
    this.masterKey = masterKey;
    this.backend = backend;
  }

  get vaultId(): string {
    return this.manifest.vaultId;
  }

  get chunkSize(): number {
    return this.manifest.content.chunkSize;
  }

  /**
   * Create a new vault in `backend`, writing its manifest.
   *
   * A password wrap and a recovery wrap are always created — the spec requires both, because a
   * vault with a single unlock path is one forgotten password away from total loss.
   */
  static async create(
    backend: StorageBackend,
    password: string,
    options: { chunkSize?: number; argon2?: Argon2Params } = {},
  ): Promise<CreateVaultResult> {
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

    await backend.put(MANIFEST_PATH, utf8(JSON.stringify(manifest, null, 2)));
    const vault = new Vault(manifest, masterKey, backend);
    await vault.ensureDirectory(ROOT_DIR_ID);
    return { vault, manifest, recoveryCode: recoverySecret };
  }

  static async readManifest(backend: StorageBackend): Promise<VaultManifest> {
    return parseManifest(await backend.get(MANIFEST_PATH));
  }

  static async unlockWithPassword(backend: StorageBackend, password: string): Promise<Vault> {
    const manifest = await Vault.readManifest(backend);
    const wrap = manifest.keyWraps.find((w) => w.type === "password");
    if (!wrap) throw new ObscuraError("vault has no password wrap");
    return new Vault(manifest, unlockWithPassword(wrap, manifest.vaultId, password), backend);
  }

  static async unlockWithRecovery(
    backend: StorageBackend,
    recoverySecret: Uint8Array,
  ): Promise<Vault> {
    const manifest = await Vault.readManifest(backend);
    const wrap = manifest.keyWraps.find((w) => w.type === "recovery");
    if (!wrap) throw new ObscuraError("vault has no recovery wrap");
    return new Vault(manifest, unlockWithRecovery(wrap, manifest.vaultId, recoverySecret), backend);
  }

  /** Attach an already-unwrapped master key (e.g. after a biometric or passkey unlock). */
  static attach(manifest: VaultManifest, masterKey: MasterKey, backend: StorageBackend): Vault {
    return new Vault(manifest, masterKey, backend);
  }

  lock(): void {
    this.masterKey.destroy();
  }

  private async ensureDirectory(dirId: string): Promise<void> {
    // Backends are object stores with no real directories, so a marker keeps an empty directory
    // addressable and lets `list` distinguish "empty" from "absent".
    const marker = `${directoryPath(this.masterKey.macKey, dirId)}/.dir`;
    if (!(await this.backend.stat(marker))) {
      await this.backend.put(marker, encryptContent(this.masterKey.encKey, this.vaultId, utf8(dirId), this.chunkSize));
    }
  }

  /** Resolve a virtual path to its parent directory ID and final segment. */
  private async resolveParent(
    path: string,
    create: boolean,
  ): Promise<{ dirId: string; name: string }> {
    const segments = splitPath(path);
    if (segments.length === 0) throw new ObscuraError("path must not be empty");
    const name = segments[segments.length - 1] as string;
    let dirId = ROOT_DIR_ID;
    for (const segment of segments.slice(0, -1)) {
      dirId = await this.resolveChildDirectory(dirId, segment, create);
    }
    return { dirId, name };
  }

  private async resolveChildDirectory(
    parentDirId: string,
    name: string,
    create: boolean,
  ): Promise<string> {
    const storedName = encryptName(this.masterKey, parentDirId, name, "directory");
    const objectPath = filePath(this.masterKey.macKey, parentDirId, storedName);

    const existing = await this.backend.stat(objectPath);
    if (existing) {
      const raw = await this.backend.get(objectPath);
      return fromUtf8(decryptContent(this.masterKey.encKey, this.vaultId, raw));
    }
    if (!create) throw new NotFoundError(`no such directory: ${name}`);

    const childDirId = newDirectoryId();
    await this.backend.put(
      objectPath,
      encryptContent(this.masterKey.encKey, this.vaultId, utf8(childDirId), this.chunkSize),
    );
    await this.ensureDirectory(childDirId);
    return childDirId;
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
    let dirId = ROOT_DIR_ID;
    for (const segment of splitPath(path)) {
      dirId = await this.resolveChildDirectory(dirId, segment, false);
    }
    await this.ensureDirectory(dirId);
  }

  async mkdirp(path: string): Promise<string> {
    let dirId = ROOT_DIR_ID;
    for (const segment of splitPath(path)) {
      dirId = await this.resolveChildDirectory(dirId, segment, true);
    }
    return dirId;
  }

  async writeFile(path: string, plaintext: Uint8Array): Promise<void> {
    const { dirId, name } = await this.resolveParent(path, true);
    const storedName = encryptName(this.masterKey, dirId, name);
    await this.backend.put(
      filePath(this.masterKey.macKey, dirId, storedName),
      encryptContent(this.masterKey.encKey, this.vaultId, plaintext, this.chunkSize),
    );
  }

  async readFile(path: string): Promise<Uint8Array> {
    const { dirId, name } = await this.resolveParent(path, false);
    const storedName = encryptName(this.masterKey, dirId, name);
    const raw = await this.backend.get(filePath(this.masterKey.macKey, dirId, storedName));
    return decryptContent(this.masterKey.encKey, this.vaultId, raw);
  }

  /**
   * Whether a file exists, without downloading it.
   *
   * Returns false for a path whose parent directory is missing, rather than throwing: callers ask
   * this to decide whether to write, and "the folder isn't there yet" is not an error for them.
   */
  async exists(path: string): Promise<boolean> {
    try {
      const { dirId, name } = await this.resolveParent(path, false);
      const storedName = encryptName(this.masterKey, dirId, name);
      return (await this.backend.stat(filePath(this.masterKey.macKey, dirId, storedName))) !== null;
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
    const { dirId, name } = await this.resolveParent(path, false);
    const storedName = encryptName(this.masterKey, dirId, name);
    await this.backend.delete(filePath(this.masterKey.macKey, dirId, storedName));
  }

  /**
   * Relocate a file within the vault.
   *
   * Both the source and destination stored names are derived from their *parent directory ids*, so
   * a move is not a rename of one object — it is a different name in a different place. The bytes
   * are untouched; only the object's identity changes, which is why this is cheap even for video.
   */
  async moveFile(from: string, to: string): Promise<void> {
    const source = await this.resolveParent(from, false);
    const sourcePath = filePath(
      this.masterKey.macKey,
      source.dirId,
      encryptName(this.masterKey, source.dirId, source.name),
    );

    const target = await this.resolveParent(to, true);
    const targetPath = filePath(
      this.masterKey.macKey,
      target.dirId,
      encryptName(this.masterKey, target.dirId, target.name),
    );

    if (sourcePath === targetPath) return;
    await moveObject(this.backend, sourcePath, targetPath);
  }

  /**
   * Persist a replacement manifest — after a password change or a wrap being revoked.
   *
   * Deliberately validates before writing. The manifest is the one object that, if written
   * malformed, locks the user out of everything: refusing to store one we would not accept back is
   * cheaper than any recovery path.
   */
  async writeManifest(manifest: VaultManifest): Promise<void> {
    if (manifest.vaultId !== this.vaultId) {
      throw new ObscuraError("refusing to write a manifest belonging to a different vault");
    }
    const serialised = utf8(JSON.stringify(manifest, null, 2));
    parseManifest(serialised);
    await this.backend.put(MANIFEST_PATH, serialised);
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
  async readDirectoryPointer(parentDirId: string, name: string): Promise<string> {
    const storedName = encryptName(this.masterKey, parentDirId, name, "directory");
    const raw = await this.backend.get(filePath(this.masterKey.macKey, parentDirId, storedName));
    return fromUtf8(decryptContent(this.masterKey.encKey, this.vaultId, raw));
  }

  /** Parsed content header, without downloading the body. */
  async headerOf(path: string): Promise<ContentHeader> {
    const { dirId, name } = await this.resolveParent(path, false);
    const storedName = encryptName(this.masterKey, dirId, name);
    const headerBytes = await this.backend.get(
      filePath(this.masterKey.macKey, dirId, storedName),
      { start: 0, end: HEADER_LEN - 1 },
    );
    return parseHeader(this.masterKey.encKey, this.vaultId, headerBytes);
  }

  /** Exact ciphertext length a plaintext of this size must occupy. */
  ciphertextSizeFor(plaintextSize: number, chunkSize: number): number {
    return ciphertextSizeOf(plaintextSize, chunkSize);
  }

  /** Plaintext size without downloading the file — reads only the 92-byte header. */
  async sizeOf(path: string): Promise<number> {
    const { dirId, name } = await this.resolveParent(path, false);
    const storedName = encryptName(this.masterKey, dirId, name);
    const headerBytes = await this.backend.get(
      filePath(this.masterKey.macKey, dirId, storedName),
      { start: 0, end: 91 },
    );
    return parseHeader(this.masterKey.encKey, this.vaultId, headerBytes).plaintextSize;
  }

  async list(path = ""): Promise<DirEntry[]> {
    let dirId = ROOT_DIR_ID;
    for (const segment of splitPath(path)) {
      dirId = await this.resolveChildDirectory(dirId, segment, false);
    }

    const prefix = `${directoryPath(this.masterKey.macKey, dirId)}/`;
    const entries: DirEntry[] = [];
    for (const objectPath of await this.backend.list(prefix)) {
      const storedName = objectPath.slice(prefix.length);
      const kind = kindOf(storedName); // null for `.dir` markers and anything foreign
      if (kind === null) continue;
      entries.push({ name: decryptName(this.masterKey, dirId, storedName), storedName, kind });
    }
    // Code-point order, NOT localeCompare. Collation depends on the host locale and ICU version, so
    // localeCompare would have the browser and the phone return the same directory in different
    // orders — and Kotlin's sortedBy is ordinal, so they genuinely disagreed until this was pinned.
    // Presentation order is a UI concern; the vault layer owes callers determinism instead.
    return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
}
