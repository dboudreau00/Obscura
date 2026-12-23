/// <reference lib="webworker" />
/**
 * Crypto worker — the only place in the web console that ever holds key material.
 *
 * Everything vault-related runs here, off the main thread, for two reasons:
 *
 *  1. Argon2id at 64 MiB and encrypting a multi-gigabyte Takeout archive would freeze the tab.
 *  2. Key material stays out of the DOM context, where an injected script or a browser extension is
 *     most likely to be looking. Not a hard boundary — a compromised page can still post messages
 *     here — but it removes the trivial path.
 *
 * The master key never crosses back to the main thread. The UI asks for operations and receives
 * results; it never receives the key.
 */

import {
  GoogleDriveBackend,
  MemoryBackend,
  MemoryJournal,
  PhotosPickerClient,
  Vault,
  blobSource,
  changePassword,
  createKeyBackup,
  createPasskeyWrap,
  describeDelay,
  describeReport,
  newThrottleState,
  recordFailure,
  recordSuccess,
  throttleDelayRemaining,
  emptyTrash,
  exportVault,
  fsck,
  importArchive,
  isObscuraFile,
  listTrash,
  loadState,
  moveToTrash,
  PHRASE_WORD_COUNT,
  phraseFingerprint,
  phraseToSecret,
  phraseWords,
  pickedItemPath,
  purgeFromTrash,
  reencryptAll,
  removeWrap,
  repair,
  restoreFromTrash,
  rotateRecoveryCode,
  saveState,
  secretToPhrase,
  summariseWraps,
  toRecoveryCode,
  unlockWithPasskey,
  unlockWithRecovery,
  type ImportProgress,
  type ImportedItem,
  type PickedMediaItem,
  type ReencryptRecord,
  type StorageBackend,
} from "@obscura/crypto-core";

type BackendConfig =
  | { kind: "memory" }
  | { kind: "drive"; accessToken: string; folderName?: string };

type Request =
  | { id: number; kind: "configureBackend"; config: BackendConfig }
  | { id: number; kind: "createVault"; password: string }
  | { id: number; kind: "unlock"; password: string }
  | { id: number; kind: "unlockWithPhrase"; phrase: string }
  | { id: number; kind: "phraseCheck"; phrase: string }
  | { id: number; kind: "unlockWithPasskey"; prfOutput: ArrayBuffer }
  | { id: number; kind: "exportVault"; root?: string }
  | {
      id: number;
      kind: "keyBackup";
      protection?: "none" | "password" | "phrase";
      passphrase?: string;
      phrase?: string;
    }
  | { id: number; kind: "enrollPasskey"; prfOutput: ArrayBuffer; credentialId: string }
  | { id: number; kind: "lock" }
  | { id: number; kind: "list"; path: string }
  | { id: number; kind: "upload"; path: string; data: ArrayBuffer }
  | { id: number; kind: "download"; path: string }
  | { id: number; kind: "remove"; path: string }
  | { id: number; kind: "mkdir"; path: string }
  | { id: number; kind: "migrate"; fileIds: string[]; purgeRevisions: boolean }
  | { id: number; kind: "trashList" }
  | { id: number; kind: "trashRestore"; entryId: string }
  | { id: number; kind: "trashPurge"; entryId: string }
  | { id: number; kind: "trashEmpty" }
  | { id: number; kind: "listWraps" }
  | { id: number; kind: "changePassword"; current: string; next: string }
  | { id: number; kind: "rotateRecovery" }
  | { id: number; kind: "revokeWrap"; wrapId: string }
  | { id: number; kind: "fsck"; deep: boolean }
  | { id: number; kind: "fsckRepair" }
  | { id: number; kind: "importTakeout"; file: File }
  | { id: number; kind: "importPicked"; items: PickedMediaItem[]; accessToken: string }
  | { id: number; kind: "mediaIndex" };

let backend: StorageBackend = new MemoryBackend();
let vault: Vault | null = null;
/** Kept so a passkey wrap can be added after unlock without re-deriving anything. */
let currentVaultId: string | null = null;

/**
 * Backoff for repeated failed unlocks in *this tab*.
 *
 * Defends the borrowed-laptop case, not a stolen vault: an attacker with a copy of the manifest is
 * not calling this code at all. See throttle.ts, and note that the real defence for a stolen file is
 * the cost of a guess, which is why key backups are sealed at 512 MiB.
 */
const throttle = newThrottleState();

async function guardThrottle(): Promise<void> {
  const wait = throttleDelayRemaining(throttle);
  if (wait > 0) {
    throw new Error(`Too many attempts. Wait ${describeDelay(wait)} and try again.`);
  }
}

function unlockFailed(): Error {
  const wait = recordFailure(throttle);
  return new Error(
    wait > 0
      ? `That did not open the vault. Wait ${describeDelay(wait)} before trying again.`
      : "That did not open the vault. Check it and try again.",
  );
}

function requireVault(): Vault {
  if (!vault) throw new Error("vault is locked");
  return vault;
}

function post(message: unknown, transfer: Transferable[] = []): void {
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(message, transfer);
}

async function handle(request: Request): Promise<{ result: unknown; transfer?: Transferable[] }> {
  switch (request.kind) {
    case "configureBackend": {
      backend =
        request.config.kind === "drive"
          ? new GoogleDriveBackend({
              getAccessToken: async () => (request.config as { accessToken: string }).accessToken,
              rootFolderName: (request.config as { folderName?: string }).folderName ?? "Obscura",
            })
          : new MemoryBackend();
      vault = null;
      return { result: { kind: request.config.kind } };
    }

    case "createVault": {
      const created = await Vault.create(backend, request.password);
      vault = created.vault;
      currentVaultId = created.manifest.vaultId;
      // The recovery code crosses to the UI exactly once, to be shown. It is not retained here and
      // cannot be re-derived — docs/AUTH.md §1.2.
      return {
        result: {
          vaultId: created.manifest.vaultId,
          // Two renderings of the same 32 bytes. The phrase is what we show; the base32 code stays
          // available for anyone who would rather store a short string in a password manager.
          recoveryPhrase: secretToPhrase(created.recoveryCode),
          recoveryCode: toRecoveryCode(created.recoveryCode),
          fingerprint: phraseFingerprint(created.recoveryCode),
          keyWraps: created.manifest.keyWraps,
        },
      };
    }

    case "unlock": {
      await guardThrottle();
      try {
        vault = await Vault.unlockWithPassword(backend, request.password);
      } catch {
        throw unlockFailed();
      }
      recordSuccess(throttle);
      currentVaultId = vault.vaultId;
      return { result: { vaultId: vault.vaultId } };
    }

    case "unlockWithPhrase": {
      // The phrase decodes to the same recovery secret the wrap was sealed under, so this is the
      // ordinary recovery path — no separate key type, no second format.
      await guardThrottle();
      const manifest = await Vault.readManifest(backend);
      const wrap = manifest.keyWraps.find((w) => w.type === "recovery");
      if (!wrap) throw new Error("this vault has no recovery phrase enrolled");
      const secret = phraseToSecret(request.phrase);
      try {
        let masterKey;
        try {
          masterKey = unlockWithRecovery(wrap, manifest.vaultId, secret);
        } catch {
          throw unlockFailed();
        }
        recordSuccess(throttle);
        vault = Vault.attach(manifest, masterKey, backend);
        currentVaultId = vault.vaultId;
        return { result: { vaultId: vault.vaultId } };
      } finally {
        secret.fill(0);
      }
    }

    /**
     * Validate a phrase without unlocking anything.
     *
     * Runs here rather than on the main thread for the same reason everything else does: the
     * decoded phrase *is* a credential — it unwraps the master key — so it should not be
     * reconstructed in the DOM context just to render a check value. The typed string is
     * unavoidably there; the derived secret does not have to be.
     */
    case "phraseCheck": {
      // Counted with the same normaliser the decoder uses, not a naive whitespace split. Pasting a
      // numbered list — "1. random / 2. gap" — is one of the most likely ways a phrase arrives, and
      // splitting on spaces counts that as 48 words and calls a perfectly good phrase invalid.
      // The unlock button worked anyway, which made it worse: the app said the phrase was wrong at
      // the exact moment someone is already afraid they have lost the vault.
      const words = phraseWords(request.phrase).length;
      if (words !== PHRASE_WORD_COUNT) {
        return { result: { words, valid: false, expected: PHRASE_WORD_COUNT } };
      }
      try {
        const secret = phraseToSecret(request.phrase);
        const fingerprint = phraseFingerprint(secret);
        secret.fill(0);
        return { result: { words, valid: true, expected: PHRASE_WORD_COUNT, fingerprint } };
      } catch (error) {
        return {
          result: {
            words,
            valid: false,
            expected: PHRASE_WORD_COUNT,
            error: error instanceof Error ? error.message : "not a valid phrase",
          },
        };
      }
    }

    case "exportVault": {
      // Assembled in memory and handed back as one blob. Streaming it to disk would need the File
      // System Access API, which Safari and Firefox still do not offer — and an export that works
      // in one browser is not an escape hatch.
      const active = requireVault();
      const chunks: Uint8Array[] = [];
      let total = 0;
      const summary = await exportVault(
        active,
        (chunk) => {
          chunks.push(chunk);
          total += chunk.length;
        },
        { root: request.root, onProgress: (progress) => post({ event: "exportProgress", progress }) },
      );
      const archive = new Uint8Array(total);
      let at = 0;
      for (const chunk of chunks) {
        archive.set(chunk, at);
        at += chunk.length;
      }
      const buffer = archive.buffer as ArrayBuffer;
      return { result: { summary, data: buffer }, transfer: [buffer] };
    }

    case "keyBackup": {
      // Sealing is the only thing that actually helps a file someone else is holding. The choice is
      // the user's because it has a real cost: a phrase-sealed backup is unrecoverable without the
      // phrase, which is exactly the situation the backup exists for.
      const active = requireVault();
      // The keys as they are stored now. A copy from when the vault was unlocked would seal an old password.
      const manifest = await active.refreshManifest();
      if (request.protection === "phrase") {
        const secret = phraseToSecret(request.phrase ?? "");
        try {
          return { result: { text: createKeyBackup(manifest, { recoverySecret: secret }) } };
        } finally {
          secret.fill(0);
        }
      }
      if (request.protection === "password") {
        if (!request.passphrase) throw new Error("a passphrase is required to seal the backup");
        return { result: { text: createKeyBackup(manifest, { passphrase: request.passphrase }) } };
      }
      return { result: { text: createKeyBackup(manifest) } };
    }

    case "unlockWithPasskey": {
      const manifest = await Vault.readManifest(backend);
      const wrap = manifest.keyWraps.find((w) => w.type === "passkey");
      if (!wrap) throw new Error("this vault has no passkey unlock enrolled");
      const masterKey = unlockWithPasskey(wrap, manifest.vaultId, new Uint8Array(request.prfOutput));
      vault = Vault.attach(manifest, masterKey, backend);
      currentVaultId = vault.vaultId;
      return { result: { vaultId: vault.vaultId } };
    }

    case "enrollPasskey": {
      const active = requireVault();
      const wrap = createPasskeyWrap(
        active.masterKey,
        active.vaultId,
        new Uint8Array(request.prfOutput),
        request.credentialId,
      );
      // Returned so the UI can persist it to the manifest and/or the server. The PRF output itself
      // never leaves this worker.
      return { result: { wrap } };
    }

    case "lock": {
      vault?.lock();
      vault = null;
      currentVaultId = null;
      return { result: { locked: true } };
    }

    case "list":
      return { result: { entries: await requireVault().list(request.path) } };

    case "mkdir": {
      await requireVault().mkdirp(request.path);
      return { result: { ok: true } };
    }

    case "upload": {
      const path = await requireVault().writeFile(request.path, new Uint8Array(request.data), "rename");
      return { result: { path } };
    }

    case "download": {
      const bytes = await requireVault().readFile(request.path);
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return { result: { data: buffer }, transfer: [buffer as ArrayBuffer] };
    }

    case "remove": {
      // Trash, not destroy. The entry comes back so the UI can offer an immediate undo, which is
      // the only affordance that makes deleting in an unrecoverable vault feel safe.
      const entry = await moveToTrash(requireVault(), request.path);
      return { result: { entry } };
    }

    case "trashList":
      return { result: { entries: await listTrash(requireVault()) } };

    case "trashRestore":
      return { result: { path: await restoreFromTrash(requireVault(), request.entryId) } };

    case "trashPurge": {
      await purgeFromTrash(requireVault(), request.entryId);
      return { result: { ok: true } };
    }

    case "trashEmpty":
      return { result: await emptyTrash(requireVault()) };

    case "listWraps":
      return { result: { wraps: summariseWraps(await requireVault().refreshManifest()) } };

    case "changePassword": {
      // changePassword re-verifies the current password itself; an unlocked handle is not proof of
      // knowing it, and this session may have been opened by a passkey.
      await requireVault().updateManifest((stored) => changePassword(stored, request.current, request.next));
      return { result: { ok: true } };
    }

    case "rotateRecovery": {
      const active = requireVault();
      let secret = new Uint8Array(0) as Uint8Array;
      await active.updateManifest((stored) => {
        const rotated = rotateRecoveryCode(stored, active.masterKey);
        secret = rotated.recoverySecret;
        return rotated.manifest;
      });
      return {
        result: {
          recoveryPhrase: secretToPhrase(secret),
          recoveryCode: toRecoveryCode(secret),
          fingerprint: phraseFingerprint(secret),
        },
      };
    }

    case "revokeWrap": {
      await requireVault().updateManifest((stored) => removeWrap(stored, request.wrapId));
      return { result: { ok: true } };
    }

    case "fsck": {
      const report = await fsck(requireVault(), {
        deep: request.deep,
        onProgress: (checked, path) => post({ event: "fsckProgress", checked, path }),
      });
      return { result: { report, summary: describeReport(report) } };
    }

    case "fsckRepair": {
      const active = requireVault();
      const outcome = await repair(active, await fsck(active));
      return {
        result: { repaired: outcome.repaired.length, skipped: outcome.skipped.length },
      };
    }

    case "migrate": {
      const active = requireVault();
      if (!("updateContent" in backend)) {
        throw new Error("the configured backend cannot rewrite files in place");
      }
      const journal = new MemoryJournal();
      const summary = await reencryptAll(
        backend as never,
        active.masterKey.encKey,
        active.vaultId,
        request.fileIds,
        journal,
        {
          purgeRevisions: request.purgeRevisions,
          onStage: (record: ReencryptRecord) => post({ event: "migrateProgress", record }),
        },
      );
      return { result: summary };
    }

    case "importTakeout": {
      const active = requireVault();
      // State lives in the vault, not in this worker, so an import survives a closed tab and can be
      // continued from a different machine.
      const { checkpoint, index } = await loadState(active);
      const summary = await importArchive(
        active,
        blobSource(request.file),
        request.file.name,
        checkpoint,
        index,
        {
          onProgress: (progress: ImportProgress) => post({ event: "importProgress", progress }),
        },
      );
      return { result: summary };
    }

    case "importPicked": {
      const active = requireVault();
      const client = new PhotosPickerClient({ getAccessToken: async () => request.accessToken });
      const { checkpoint, index } = await loadState(active);

      let imported = 0;
      let skipped = 0;
      const failures: { entry: string; reason: string }[] = [];

      for (const [position, item] of request.items.entries()) {
        const name = item.mediaFile?.filename ?? item.id;
        post({
          event: "importProgress",
          progress: {
            archive: "Google Photos",
            entry: name,
            processed: position + 1,
            total: request.items.length,
            imported,
            skipped,
            failed: failures.length,
          },
        });

        // Picked items carry no content hash, so the item id is the dedupe key. Picking the same
        // photo twice across two sessions is common and must not upload it twice.
        if (checkpoint.entries.has(item.id)) {
          skipped++;
          continue;
        }

        try {
          const bytes = await client.downloadItem(item);
          const path = await active.writeFile(pickedItemPath(item), bytes, "rename");
          const record: ImportedItem = {
            vaultPath: path,
            archivePath: `picker/${item.id}`,
            size: bytes.length,
            sha256: "",
            // The Picker API withholds GPS entirely — see the note in crypto-core/src/photos.ts.
            // Recording only what Google actually returned keeps the index honest.
            metadata: item.createTime
              ? { photoTakenTime: Math.floor(new Date(item.createTime).getTime() / 1000) }
              : {},
            albums: [],
            duplicate: false,
          };
          index.push(record);
          checkpoint.entries.add(item.id);
          imported++;
          if (imported % 10 === 0) await saveState(active, checkpoint, index);
        } catch (error) {
          failures.push({
            entry: name,
            reason: error instanceof Error ? error.message : "download failed",
          });
        }
      }

      await saveState(active, checkpoint, index);
      return { result: { imported, skipped, failed: failures.length, failures } };
    }

    case "mediaIndex": {
      const { index } = await loadState(requireVault());
      return { result: { items: index } };
    }
  }
}

self.addEventListener("message", (event: MessageEvent<Request>) => {
  const request = event.data;
  void handle(request)
    .then(({ result, transfer }) => post({ id: request.id, ok: true, result }, transfer ?? []))
    .catch((error: unknown) => {
      // Never forward the raw error object — a stack frame can carry key material.
      post({
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : "operation failed",
      });
    });
});

export { isObscuraFile, currentVaultId };
