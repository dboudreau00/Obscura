/**
 * Vault integrity check.
 *
 * A flat object store plus an encrypted tree has failure modes that neither half can see on its
 * own: an upload that half-landed, a directory pointer whose target no longer exists, an object
 * left behind by an interrupted move. None of these announce themselves — the vault just quietly
 * has a file you cannot open, or pays for bytes nothing references.
 *
 * This walks both halves and reports the disagreements. **It never mutates by default.** A repair
 * that guesses wrong on an encrypted vault destroys the only copy, so the default is a report the
 * user can read, and each repair is opt-in and individually described.
 *
 * What it deliberately cannot check: whether a file's *contents* are what the user expects. Every
 * chunk is authenticated, so anything that decrypts is genuine — the useful question is only
 * whether it decrypts at all, and `deep` answers that at the cost of downloading everything.
 */

import { ciphertextSizeOf } from "./content.ts";
import { FormatError, IntegrityError, LockedError, NotFoundError, ObscuraError } from "./errors.ts";
import { directoryPath, isOrphanedShortName, kindOf, ROOT_DIR_ID } from "./names.ts";
import type { StoredObject } from "./types.ts";
import { MANIFEST_PATH, OBJECTS_PREFIX, Vault } from "./vault.ts";

export type FindingKind =
  /** The vault file is missing or damaged in storage, while this session still has it in memory. */
  | "missing-manifest"
  /** An object under a directory prefix whose name will not decrypt with this vault's key. */
  | "undecryptable-name"
  /** A directory pointer whose target directory has no marker — the subtree is unreachable. */
  | "dangling-directory"
  /** A directory marker with no pointer to it from anywhere — its contents are unreachable. */
  | "orphaned-directory"
  /** A stored object under no known directory prefix. */
  | "stray-object"
  /**
   * A file parked under a hashed alias by the withdrawn §7.3 name-shortening.
   *
   * Reported separately from `stray-object` because it is not debris — it is one of the user's
   * files, with its bytes intact, that no listing can reach. It needs saying in those words.
   */
  | "unreachable-long-name"
  /** The file exists but its header will not parse or its chunks will not authenticate. */
  | "unreadable-file"
  /** The object's byte length does not match what its header claims. */
  | "size-mismatch";

export interface Finding {
  kind: FindingKind;
  /** Physical object path, always present — it is the only identifier that definitely exists. */
  objectPath: string;
  /** Virtual path, when the name could be decrypted. */
  vaultPath?: string;
  detail: string;
  /** True when `repair` knows a safe, non-destructive action for this finding. */
  repairable: boolean;
}

export interface FsckReport {
  checkedObjects: number;
  checkedFiles: number;
  directories: number;
  /** Total ciphertext bytes seen, so the caller can reconcile against the provider's usage figure. */
  totalCiphertextBytes: number;
  findings: Finding[];
  /** True when nothing was wrong. */
  healthy: boolean;
}

export interface FsckOptions {
  /**
   * Download and decrypt every file rather than only reading headers.
   *
   * Off by default: it is the difference between a few hundred ranged reads and re-downloading the
   * entire vault, which on a metered connection is a decision the user should make explicitly.
   */
  deep?: boolean;
  onProgress?: (checked: number, path: string) => void;
  /** Stop between files. A deep check of a large vault takes hours. */
  signal?: { aborted: boolean };
}

/** Files that operating systems drop into any folder they show. Not ours, and not a problem. */
const SYSTEM_FILES = new Set([".ds_store", "desktop.ini", "thumbs.db"]);

function isSystemFile(objectPath: string): boolean {
  return SYSTEM_FILES.has(objectPath.slice(objectPath.lastIndexOf("/") + 1).toLowerCase());
}

/**
 * True for errors that say something about the object. Anything else says that the storage did not answer,
 * and reporting that as a damaged file would be a false alarm about someone's photos.
 */
function isAboutTheObject(error: unknown): boolean {
  if (error instanceof LockedError) return false;
  return error instanceof IntegrityError || error instanceof FormatError || error instanceof NotFoundError;
}

/**
 * Walk the vault and report inconsistencies.
 *
 * The walk is breadth-first from the root directory id, collecting every physical object it can
 * account for. Anything left over in the backend at the end is, by definition, unreferenced.
 */
export async function fsck(vault: Vault, options: FsckOptions = {}): Promise<FsckReport> {
  const findings: Finding[] = [];
  const accountedFor = new Set<string>();
  let checkedFiles = 0;
  let totalCiphertextBytes = 0;

  const stored = await Vault.inspect(vault.backend);
  if (stored.state !== "vault") {
    findings.push({
      kind: "missing-manifest",
      objectPath: MANIFEST_PATH,
      detail:
        "The vault file is missing or damaged. Without it the vault cannot be unlocked again. " +
        "It is still open here, so it can be written back now.",
      repairable: stored.state !== "newer",
    });
  }

  // Directory ids reachable from the root, and the virtual path each was reached by.
  const reachable = new Map<string, string>([[ROOT_DIR_ID, ""]]);
  const queue: string[] = [ROOT_DIR_ID];

  while (queue.length > 0) {
    const dirId = queue.shift() as string;
    const virtualDir = reachable.get(dirId) ?? "";
    const prefix = `${directoryPath(vault.masterKey.macKey, dirId)}/`;
    const marker = `${prefix}.dir`;
    const objects: StoredObject[] = vault.backend.listObjects
      ? await vault.backend.listObjects(prefix)
      : (await vault.backend.list(prefix)).map((path) => ({ path }));

    if (!objects.some((object) => object.path === marker)) {
      findings.push({
        kind: "dangling-directory",
        objectPath: marker,
        vaultPath: virtualDir || "/",
        detail: "The folder has lost its marker. The files in it are fine.",
        repairable: true,
      });
    }

    for (const { path: objectPath, size: listedSize } of objects) {
      if (options.signal?.aborted) throw new ObscuraError("The check was stopped.");
      accountedFor.add(objectPath);
      if (objectPath === marker || isSystemFile(objectPath)) continue;
      const storedName = objectPath.slice(prefix.length);

      const kind = kindOf(storedName);
      if (kind === null) {
        findings.push(
          isOrphanedShortName(storedName)
            ? {
                kind: "unreachable-long-name",
                objectPath,
                detail:
                  "A file whose name was too long, written by an early version that did not keep the real name. " +
                  "The contents are intact, but no listing can find it and an export will silently leave it out.",
                repairable: false,
              }
            : { kind: "stray-object", objectPath, detail: "Not a vault file.", repairable: false },
        );
        continue;
      }

      let name: string;
      try {
        name = vault.decryptStoredName(dirId, storedName);
      } catch (error) {
        if (!isAboutTheObject(error)) throw error;
        findings.push({
          kind: "undecryptable-name",
          objectPath,
          detail:
            "The name does not decrypt. This is usually a conflict copy made by a sync tool, with the original " +
            "still in its place. It can also belong to another vault.",
          repairable: false,
        });
        continue;
      }

      const vaultPath = virtualDir ? `${virtualDir}/${name}` : name;

      if (kind === "directory") {
        try {
          const childId = await vault.readPointerAt(objectPath);
          if (!reachable.has(childId)) {
            reachable.set(childId, vaultPath);
            queue.push(childId);
          }
        } catch (error) {
          if (!isAboutTheObject(error)) throw error;
          findings.push({
            kind: "dangling-directory",
            objectPath,
            vaultPath,
            detail:
              "The folder cannot be opened, because the record that says where its files are is damaged. " +
              "The files are still stored.",
            repairable: false,
          });
        }
        continue;
      }

      checkedFiles++;
      options.onProgress?.(checkedFiles, vaultPath);

      try {
        const header = await vault.headerAt(objectPath);
        const size = listedSize ?? (await vault.backend.stat(objectPath))?.size;
        const expected = ciphertextSizeOf(header.plaintextSize, header.chunkSize);
        totalCiphertextBytes += size ?? 0;
        if (size !== undefined && size !== expected) {
          findings.push({
            kind: "size-mismatch",
            objectPath,
            vaultPath,
            detail: `The file was cut short or only partly written: ${size} bytes are stored and ${expected} are expected.`,
            repairable: false,
          });
          continue;
        }
        if (options.deep) await vault.verifyAt(objectPath);
      } catch (error) {
        if (!isAboutTheObject(error)) throw error;
        findings.push({
          kind: "unreadable-file",
          objectPath,
          vaultPath,
          detail: "The contents do not decrypt: the file is damaged, cut short, or from another vault.",
          repairable: false,
        });
      }
    }
  }

  // Anything the walk never touched is unreferenced. It may be recoverable data — the residue of an
  // interrupted move — or dead weight paying for storage. Reported, never deleted. Only the vault's own
  // corner of the folder counts: people keep other things beside a vault.
  const everything = await vault.backend.list(OBJECTS_PREFIX);
  for (const objectPath of everything) {
    if (accountedFor.has(objectPath) || isSystemFile(objectPath)) continue;
    findings.push({
      kind: "orphaned-directory",
      objectPath,
      detail:
        "No folder leads to this object. It may be left over from an interrupted upload or move, or belong to " +
        "a folder whose record was lost.",
      repairable: false,
    });
  }

  return {
    checkedObjects: everything.length + (stored.state === "vault" ? 1 : 0),
    checkedFiles,
    directories: reachable.size,
    totalCiphertextBytes,
    findings,
    healthy: findings.length === 0,
  };
}

/**
 * Apply the repairs that are unambiguously safe.
 *
 * Two qualify: recreating a missing directory marker, and writing the vault file back while the vault is
 * still open. Both add an object and destroy nothing. Everything else in a `FsckReport` needs a human to
 * decide, and pretending otherwise is how a repair tool eats a vault.
 */
export async function repair(
  vault: Vault,
  report: FsckReport,
): Promise<{ repaired: Finding[]; skipped: Finding[] }> {
  const repaired: Finding[] = [];
  const skipped: Finding[] = [];

  for (const finding of report.findings) {
    if (!finding.repairable) {
      skipped.push(finding);
      continue;
    }
    try {
      if (finding.kind === "missing-manifest") await Vault.restoreManifest(vault.backend, vault.manifest);
      else await vault.ensureDirectoryMarker(finding.vaultPath ?? "");
      repaired.push(finding);
    } catch (error) {
      if (error instanceof LockedError) throw error;
      skipped.push(finding);
    }
  }
  return { repaired, skipped };
}

/** Human-readable summary, for a CLI or a status panel. */
export function describeReport(report: FsckReport): string {
  const scope = `${report.checkedFiles} file(s) in ${report.directories} folder(s) checked`;
  if (report.healthy) return `No problems found. ${scope}.`;
  const byKind = new Map<FindingKind, number>();
  for (const finding of report.findings) {
    byKind.set(finding.kind, (byKind.get(finding.kind) ?? 0) + 1);
  }
  const parts = [...byKind.entries()].map(([kind, count]) => `${count} ${kind}`);
  return `${report.findings.length} problem(s) found: ${parts.join(", ")}. ${scope}.`;
}
