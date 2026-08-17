/**
 * In-place re-encryption of existing Google Drive files.
 *
 * This is the most dangerous operation in the product: it replaces the bytes of a file the user
 * already owns, and at the end it deletes the revisions holding the plaintext. Done wrong, it
 * destroys the only copy of someone's photo. So the algorithm is built around one rule:
 *
 *     NEVER destroy the plaintext until the encrypted copy has been read back from the remote
 *     and proven to decrypt to the exact original bytes.
 *
 * Verification happens twice — once locally (did we encrypt correctly?) and once against the remote
 * after upload (did the bytes survive the round trip?). Revision purging is a separate, final stage
 * that only runs after both succeed. If anything fails, the plaintext revision is still there and
 * the file is recoverable.
 *
 * Why this works on Drive at all (see docs/RESEARCH.md §6):
 *  - `files.update` replaces content while preserving the fileId, so links, permissions, and
 *    comments survive.
 *  - The `drive.file` scope covers files the user picks via Google Picker, *including pre-existing
 *    ones* — so no restricted scope and no CASA assessment.
 *  - `revisions.delete` works on binary blob files (images, videos, PDFs), which is exactly the
 *    photo case. It does NOT work on Google Workspace documents.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { decryptContent, encryptContent } from "./content.ts";
import { IntegrityError, ObscuraError } from "./errors.ts";
import { toHex } from "./encoding.ts";
import { MAGIC, type StorageBackend } from "./types.ts";

/**
 * Backend operations needed for in-place rewriting, beyond the plain path-addressed
 * {@link StorageBackend}. Drive is addressed by opaque fileId here, not by path, because preserving
 * the fileId is the entire point.
 */
export interface RevisionCapableBackend extends StorageBackend {
  /** Replace file content, preserving the file's identity. Drive: `files.update` + media upload. */
  updateContent(fileId: string, data: Uint8Array): Promise<void>;
  getContent(fileId: string): Promise<Uint8Array>;
  listRevisions(fileId: string): Promise<Revision[]>;
  /** Drive refuses to delete the head revision and any revision of a Workspace document. */
  deleteRevision(fileId: string, revisionId: string): Promise<void>;
}

export interface Revision {
  id: string;
  /** The current content. Never deletable, and never the one we want to purge. */
  isHead: boolean;
}

export type ReencryptStage =
  | "pending"
  | "locally-verified"
  | "uploaded"
  | "remotely-verified"
  | "revisions-purged"
  | "done"
  | "skipped"
  | "failed";

export interface ReencryptRecord {
  fileId: string;
  stage: ReencryptStage;
  /** SHA-256 of the original plaintext — the invariant every verification checks against. */
  plaintextSha256?: string;
  plaintextSize?: number;
  revisionsPurged?: number;
  error?: string;
}

/**
 * Durable progress log.
 *
 * A migration over a large library will be interrupted — the tab closes, the phone sleeps, the
 * network drops. The journal makes each file's progress resumable and the whole run idempotent.
 * In production this is Room on Android and IndexedDB in the browser.
 */
export interface ReencryptJournal {
  get(fileId: string): Promise<ReencryptRecord | undefined>;
  put(record: ReencryptRecord): Promise<void>;
}

export class MemoryJournal implements ReencryptJournal {
  readonly records = new Map<string, ReencryptRecord>();
  async get(fileId: string): Promise<ReencryptRecord | undefined> {
    return this.records.get(fileId);
  }
  async put(record: ReencryptRecord): Promise<void> {
    this.records.set(record.fileId, { ...record });
  }
}

/** True when `bytes` already begins with the OBSCURA-1 magic. Cheap guard against double-encryption. */
export function isObscuraFile(bytes: Uint8Array): boolean {
  if (bytes.length < MAGIC.length) return false;
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) return false;
  return true;
}

export interface ReencryptOptions {
  /**
   * Delete the revisions holding the plaintext once the encrypted copy is verified.
   *
   * Defaults to `false`. Leaving it off gives an encrypted head revision with the plaintext still
   * recoverable from history — safe, but it does **not** remove Google's plaintext copy, so it does
   * not achieve what the user asked for. Turn it on deliberately, and tell the user plainly.
   */
  purgeRevisions?: boolean;
  chunkSize?: number;
  /** Progress callback, invoked after each stage transition. */
  onStage?: (record: ReencryptRecord) => void;
}

/**
 * Encrypt one existing remote file in place.
 *
 * Safe to call repeatedly: an already-encrypted file is recorded as `skipped`, and an interrupted
 * run resumes from its last recorded stage.
 */
export async function reencryptInPlace(
  backend: RevisionCapableBackend,
  encKey: Uint8Array,
  vaultId: string,
  fileId: string,
  journal: ReencryptJournal,
  options: ReencryptOptions = {},
): Promise<ReencryptRecord> {
  const existing = await journal.get(fileId);
  if (existing?.stage === "done" || existing?.stage === "skipped") return existing;

  const record: ReencryptRecord = existing ?? { fileId, stage: "pending" };
  const advance = async (stage: ReencryptStage, patch: Partial<ReencryptRecord> = {}) => {
    Object.assign(record, patch, { stage });
    await journal.put(record);
    options.onStage?.(record);
  };

  try {
    const original = await backend.getContent(fileId);

    if (isObscuraFile(original)) {
      // Already ciphertext — either ours from a previous run, or someone else's. Either way,
      // encrypting it again would be wrong.
      await advance("skipped");
      return record;
    }

    const plaintextSha256 = toHex(sha256(original));
    const ciphertext = encryptContent(encKey, vaultId, original, options.chunkSize);

    // Local verification: prove the round trip before any remote mutation. A bug here would
    // otherwise only surface after the original was already overwritten.
    const localCheck = decryptContent(encKey, vaultId, ciphertext);
    if (toHex(sha256(localCheck)) !== plaintextSha256) {
      throw new IntegrityError("local round-trip verification failed — refusing to touch the remote file");
    }
    await advance("locally-verified", { plaintextSha256, plaintextSize: original.length });

    await backend.updateContent(fileId, ciphertext);
    await advance("uploaded");

    // Remote verification: read back what the provider actually stored. This is what catches a
    // truncated upload, a proxy that mangled the body, or provider-side transformation.
    //
    // Any failure here — decrypt throwing, or a hash mismatch — must surface as the *same* clear
    // message, because the operationally important fact is not which check failed but that the
    // plaintext is still intact and the file is recoverable.
    const stored = await backend.getContent(fileId);
    let remoteOk = false;
    try {
      remoteOk = toHex(sha256(decryptContent(encKey, vaultId, stored))) === plaintextSha256;
    } catch {
      remoteOk = false;
    }
    if (!remoteOk) {
      throw new IntegrityError(
        "remote verification failed — the stored ciphertext does not decrypt to the original; " +
          "plaintext revisions have been left intact so the file can be restored",
      );
    }
    await advance("remotely-verified");

    if (options.purgeRevisions) {
      // Only now is it safe. The head revision is the verified ciphertext; everything older holds
      // plaintext and is what we are here to remove.
      const revisions = await backend.listRevisions(fileId);
      let purged = 0;
      for (const revision of revisions) {
        if (revision.isHead) continue;
        await backend.deleteRevision(fileId, revision.id);
        purged++;
      }
      await advance("revisions-purged", { revisionsPurged: purged });
    }

    await advance("done");
    return record;
  } catch (error) {
    const message = error instanceof Error ? error.message : "re-encryption failed";
    await advance("failed", { error: message });
    throw error instanceof ObscuraError ? error : new ObscuraError(message);
  }
}

export interface MigrationSummary {
  total: number;
  encrypted: number;
  skipped: number;
  failed: number;
  records: ReencryptRecord[];
}

/**
 * Re-encrypt many files, continuing past individual failures.
 *
 * One bad file must not abort a migration over thousands — but the failures are surfaced rather
 * than swallowed, because a partially-migrated library the user believes is complete is worse than
 * one they know is half done.
 */
export async function reencryptAll(
  backend: RevisionCapableBackend,
  encKey: Uint8Array,
  vaultId: string,
  fileIds: string[],
  journal: ReencryptJournal,
  options: ReencryptOptions = {},
): Promise<MigrationSummary> {
  const records: ReencryptRecord[] = [];
  let encrypted = 0;
  let skipped = 0;
  let failed = 0;

  for (const fileId of fileIds) {
    try {
      const record = await reencryptInPlace(backend, encKey, vaultId, fileId, journal, options);
      records.push(record);
      if (record.stage === "skipped") skipped++;
      else encrypted++;
    } catch {
      const record = (await journal.get(fileId)) ?? { fileId, stage: "failed" as const };
      records.push(record);
      failed++;
    }
  }

  return { total: fileIds.length, encrypted, skipped, failed, records };
}
