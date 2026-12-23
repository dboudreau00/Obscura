/**
 * Main-thread handle to the crypto worker.
 *
 * Deliberately thin, and the rule it enforces is the important part: the main thread may request
 * operations and receive results, but never holds the master key. Anything that would move key
 * material across this boundary is a bug, not an optimisation.
 */

export interface DirEntry {
  name: string;
  storedName: string;
  kind: "file" | "directory";
}

export interface MigrateRecord {
  fileId: string;
  stage: string;
  plaintextSize?: number;
  revisionsPurged?: number;
  error?: string;
}

export interface ImportProgress {
  archive: string;
  entry: string;
  processed: number;
  total: number;
  imported: number;
  skipped: number;
  failed: number;
}

export interface ImportSummary {
  imported: number;
  duplicates?: number;
  skipped: number;
  failed: number;
  failures: { entry: string; reason: string }[];
  withoutMetadata?: number;
}

export interface ExportProgress {
  path: string;
  filesDone: number;
  bytesDone: number;
}

export interface ExportSummary {
  files: number;
  directories: number;
  bytes: number;
  archiveBytes: number;
  failures: { path: string; reason: string }[];
}

export interface TrashEntry {
  id: string;
  /** Null when the record of where it was is lost. The file itself is intact. */
  originalPath: string | null;
  size: number;
  deletedAt: string | null;
}

export interface KeyWrapSummary {
  id: string;
  type: "password" | "passkey" | "device" | "recovery";
  label: string;
  createdAt: string;
  credentialId?: string;
}

export interface FsckFinding {
  kind: string;
  objectPath: string;
  vaultPath?: string;
  detail: string;
  repairable: boolean;
}

export interface FsckReport {
  checkedObjects: number;
  checkedFiles: number;
  directories: number;
  totalCiphertextBytes: number;
  findings: FsckFinding[];
  healthy: boolean;
}

export interface MediaIndexItem {
  vaultPath: string;
  size: number;
  albums: string[];
  metadata: {
    photoTakenTime?: number;
    geo?: { latitude: number; longitude: number };
    people?: string[];
    description?: string;
  };
}

let nextId = 1;

export class VaultClient {
  private readonly worker: Worker;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  /** Fired for each stage transition during an in-place migration. */
  onMigrateProgress: ((record: MigrateRecord) => void) | null = null;
  /** Fired per item during a Takeout or Photos import. */
  onImportProgress: ((progress: ImportProgress) => void) | null = null;
  /** Fired per file while a vault is being decrypted into an archive. */
  onExportProgress: ((progress: ExportProgress) => void) | null = null;

  constructor() {
    this.worker = new Worker(new URL("./crypto.worker.ts", import.meta.url), { type: "module" });
    this.worker.addEventListener("message", (event: MessageEvent) => {
      const data = event.data as {
        id?: number;
        ok?: boolean;
        result?: unknown;
        error?: string;
        event?: string;
        record?: MigrateRecord;
        progress?: ImportProgress | ExportProgress;
      };

      if (data.event === "migrateProgress" && data.record) {
        this.onMigrateProgress?.(data.record);
        return;
      }
      if (data.event === "importProgress" && data.progress) {
        this.onImportProgress?.(data.progress as ImportProgress);
        return;
      }
      if (data.event === "exportProgress" && data.progress) {
        this.onExportProgress?.(data.progress as ExportProgress);
        return;
      }
      if (data.id === undefined) return;

      const entry = this.pending.get(data.id);
      if (!entry) return;
      this.pending.delete(data.id);
      if (data.ok) entry.resolve(data.result);
      else entry.reject(new Error(data.error ?? "worker error"));
    });
  }

  private call<T>(message: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.worker.postMessage({ id, ...message }, transfer);
    });
  }

  configureBackend(config: { kind: "memory" } | { kind: "drive"; accessToken: string; folderName?: string }) {
    return this.call<{ kind: string }>({ kind: "configureBackend", config });
  }

  createVault(password: string) {
    return this.call<{
      vaultId: string;
      recoveryPhrase: string;
      recoveryCode: string;
      fingerprint: string;
      keyWraps: unknown[];
    }>({ kind: "createVault", password });
  }

  /**
   * Validate a typed phrase and get its check value.
   *
   * In the worker rather than inline, because decoding a phrase reconstructs a credential that can
   * unwrap the master key — the typed string is unavoidably in the DOM, the derived secret need not
   * be.
   */
  phraseCheck(phrase: string) {
    return this.call<{
      words: number;
      expected: number;
      valid: boolean;
      fingerprint?: string;
      error?: string;
    }>({ kind: "phraseCheck", phrase });
  }

  unlock(password: string) {
    return this.call<{ vaultId: string }>({ kind: "unlock", password });
  }

  /** Unlock from the 24-word phrase. Same wrap, same secret — just the readable spelling of it. */
  unlockWithPhrase(phrase: string) {
    return this.call<{ vaultId: string }>({ kind: "unlockWithPhrase", phrase });
  }

  /** Decrypt the whole vault into a ZIP. The archive is transferred, not copied. */
  exportVault(root?: string) {
    return this.call<{ summary: ExportSummary; data: ArrayBuffer }>({ kind: "exportVault", root });
  }

  /**
   * The manifest, for offline storage. Wrapped keys only — no plaintext.
   *
   * `protection` is what makes the file survivable if someone else gets it. Unsealed, it is the same
   * wrapped key that sits in your storage provider and can be attacked offline at full speed;
   * sealed, each guess costs half a gigabyte and several seconds, or — with `phrase` — there is no
   * password to guess at all.
   */
  keyBackup(options: { protection?: "none" | "password" | "phrase"; passphrase?: string; phrase?: string } = {}) {
    return this.call<{ text: string }>({ kind: "keyBackup", ...options });
  }

  unlockWithPasskey(prfOutput: ArrayBuffer) {
    return this.call<{ vaultId: string }>({ kind: "unlockWithPasskey", prfOutput });
  }

  enrollPasskey(prfOutput: ArrayBuffer, credentialId: string) {
    return this.call<{ wrap: unknown }>({ kind: "enrollPasskey", prfOutput, credentialId });
  }

  lock() {
    return this.call<{ locked: boolean }>({ kind: "lock" });
  }

  list(path = "") {
    return this.call<{ entries: DirEntry[] }>({ kind: "list", path });
  }

  mkdir(path: string) {
    return this.call<{ ok: boolean }>({ kind: "mkdir", path });
  }

  /** The buffer is transferred rather than copied — plaintext should exist in exactly one place. */
  upload(path: string, data: ArrayBuffer) {
    return this.call<{ path: string }>({ kind: "upload", path, data }, [data]);
  }

  download(path: string) {
    return this.call<{ data: ArrayBuffer }>({ kind: "download", path });
  }

  /** Moves the file to the trash and returns the entry, so the caller can offer an undo. */
  remove(path: string) {
    return this.call<{ entry: TrashEntry }>({ kind: "remove", path });
  }

  /**
   * Import a Takeout archive.
   *
   * The `File` is handed over as a reference, not as bytes — the browser reads slices of it inside
   * the worker on demand. A 50 GB archive therefore never passes through main-thread memory, and
   * the plaintext photos never exist outside the worker at all.
   */
  importTakeout(file: File) {
    return this.call<ImportSummary>({ kind: "importTakeout", file });
  }

  /** Download and encrypt items the user picked in Google's own picker UI. */
  importPicked(items: unknown[], accessToken: string) {
    return this.call<ImportSummary>({ kind: "importPicked", items, accessToken });
  }

  mediaIndex() {
    return this.call<{ items: MediaIndexItem[] }>({ kind: "mediaIndex" });
  }

  // ── trash ───────────────────────────────────────────────────────────────────

  trashList() {
    return this.call<{ entries: TrashEntry[] }>({ kind: "trashList" });
  }

  trashRestore(entryId: string) {
    return this.call<{ path: string }>({ kind: "trashRestore", entryId });
  }

  trashPurge(entryId: string) {
    return this.call<{ ok: boolean }>({ kind: "trashPurge", entryId });
  }

  trashEmpty() {
    return this.call<{ purged: number; reclaimedBytes: number }>({ kind: "trashEmpty" });
  }

  // ── keys ────────────────────────────────────────────────────────────────────

  listWraps() {
    return this.call<{ wraps: KeyWrapSummary[] }>({ kind: "listWraps" });
  }

  changePassword(current: string, next: string) {
    return this.call<{ oldVersionsRemain: boolean }>({ kind: "changePassword", current, next });
  }

  rotateRecovery() {
    return this.call<{
      recoveryPhrase: string;
      recoveryCode: string;
      fingerprint: string;
      oldVersionsRemain: boolean;
    }>({ kind: "rotateRecovery" });
  }

  revokeWrap(wrapId: string) {
    return this.call<{ oldVersionsRemain: boolean }>({ kind: "revokeWrap", wrapId });
  }

  // ── integrity ───────────────────────────────────────────────────────────────

  fsck(deep = false) {
    return this.call<{ report: FsckReport; summary: string }>({ kind: "fsck", deep });
  }

  fsckRepair() {
    return this.call<{ repaired: number; skipped: number }>({ kind: "fsckRepair" });
  }

  migrate(fileIds: string[], purgeRevisions: boolean) {
    return this.call<{
      total: number;
      encrypted: number;
      skipped: number;
      failed: number;
      records: MigrateRecord[];
    }>({ kind: "migrate", fileIds, purgeRevisions });
  }
}

/** Singleton — one worker per tab keeps the unlocked key in a single place. */
let instance: VaultClient | null = null;
export function vaultClient(): VaultClient {
  return (instance ??= new VaultClient());
}
