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

import { IntegrityError } from "./errors.ts";
import { directoryPath, isOrphanedShortName, kindOf, ROOT_DIR_ID } from "./names.ts";
import { MANIFEST_PATH as MANIFEST_OBJECT, type Vault } from "./vault.ts";

export type FindingKind =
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

  // Directory ids reachable from the root, and the virtual path each was reached by.
  const reachable = new Map<string, string>([[ROOT_DIR_ID, ""]]);
  const queue: string[] = [ROOT_DIR_ID];

  while (queue.length > 0) {
    const dirId = queue.shift() as string;
    const virtualDir = reachable.get(dirId) ?? "";
    const prefix = `${directoryPath(vault.masterKey.macKey, dirId)}/`;

    const marker = `${prefix}.dir`;
    accountedFor.add(marker);
    if (!(await vault.backend.stat(marker))) {
      findings.push({
        kind: "dangling-directory",
        objectPath: marker,
        vaultPath: virtualDir || "/",
        detail:
          "directory marker is missing; the folder still lists but an empty one is " +
          "indistinguishable from a deleted one",
        repairable: true,
      });
    }

    for (const objectPath of await vault.backend.list(prefix)) {
      accountedFor.add(objectPath);
      const storedName = objectPath.slice(prefix.length);
      if (storedName === ".dir") continue;

      const kind = kindOf(storedName);
      if (kind === null) {
        if (isOrphanedShortName(storedName)) {
          findings.push({
            kind: "unreachable-long-name",
            objectPath,
            detail:
              "a file whose name was too long for the backend, written by a build that aliased it " +
              "to a hash and never recorded the real name. The contents are intact and decrypt " +
              "normally, but no listing can find it and an export will silently leave it out. " +
              "Recover it by reading this object directly; names are now capped at write time so " +
              "nothing new lands here.",
            repairable: false,
          });
          continue;
        }
        findings.push({
          kind: "stray-object",
          objectPath,
          detail: `unrecognised object name "${storedName}" — neither .obs nor .obsd nor a marker`,
          repairable: false,
        });
        continue;
      }

      let name: string;
      try {
        name = vault.decryptStoredName(dirId, storedName);
      } catch {
        findings.push({
          kind: "undecryptable-name",
          objectPath,
          detail:
            "the name will not decrypt with this vault's key — it belongs to a different vault, " +
            "or the object was written into the wrong folder",
          repairable: false,
        });
        continue;
      }

      const vaultPath = virtualDir ? `${virtualDir}/${name}` : name;

      if (kind === "directory") {
        try {
          const childId = await vault.readDirectoryPointer(dirId, name);
          if (!reachable.has(childId)) {
            reachable.set(childId, vaultPath);
            queue.push(childId);
          }
        } catch {
          findings.push({
            kind: "dangling-directory",
            objectPath,
            vaultPath,
            detail: "directory pointer will not decrypt, so the subtree beneath it is unreachable",
            repairable: false,
          });
        }
        continue;
      }

      checkedFiles++;
      options.onProgress?.(checkedFiles, vaultPath);

      const stat = await vault.backend.stat(objectPath);
      if (stat) totalCiphertextBytes += stat.size;

      try {
        const header = await vault.headerOf(vaultPath);
        const expected = vault.ciphertextSizeFor(header.plaintextSize, header.chunkSize);
        if (stat && stat.size !== expected) {
          findings.push({
            kind: "size-mismatch",
            objectPath,
            vaultPath,
            detail: `stored ${stat.size} bytes, header says it should be ${expected} — truncated or partially written`,
            repairable: false,
          });
          continue;
        }
        if (options.deep) await vault.readFile(vaultPath);
      } catch (error) {
        findings.push({
          kind: "unreadable-file",
          objectPath,
          vaultPath,
          detail:
            error instanceof IntegrityError
              ? "content failed authentication — corrupted, truncated, or from another vault"
              : error instanceof Error
                ? error.message
                : "unreadable",
          repairable: false,
        });
      }
    }
  }

  // Anything the walk never touched is unreferenced. It may be recoverable data — the residue of an
  // interrupted move — or dead weight paying for storage. Reported, never deleted.
  const everything = await vault.backend.list("");
  for (const objectPath of everything) {
    if (accountedFor.has(objectPath) || objectPath === MANIFEST_OBJECT) continue;
    findings.push({
      kind: "orphaned-directory",
      objectPath,
      detail:
        "object is not referenced from any directory reachable from the root — possibly the " +
        "residue of an interrupted upload or move",
      repairable: false,
    });
  }

  return {
    checkedObjects: everything.length,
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
 * Only one class qualifies today: recreating a missing directory marker, which adds an object and
 * destroys nothing. Everything else in a `FsckReport` needs a human to decide, and pretending
 * otherwise is how a repair tool eats a vault.
 */
export async function repair(
  vault: Vault,
  report: FsckReport,
): Promise<{ repaired: Finding[]; skipped: Finding[] }> {
  const repaired: Finding[] = [];
  const skipped: Finding[] = [];

  for (const finding of report.findings) {
    if (!finding.repairable || finding.kind !== "dangling-directory") {
      skipped.push(finding);
      continue;
    }
    try {
      await vault.ensureDirectoryMarker(finding.vaultPath === "/" ? "" : (finding.vaultPath ?? ""));
      repaired.push(finding);
    } catch {
      skipped.push(finding);
    }
  }
  return { repaired, skipped };
}

/** Human-readable summary, for a CLI or a status panel. */
export function describeReport(report: FsckReport): string {
  if (report.healthy) {
    return `Vault is healthy — ${report.checkedFiles} file(s) across ${report.directories} folder(s), ${report.totalCiphertextBytes} ciphertext bytes.`;
  }
  const byKind = new Map<FindingKind, number>();
  for (const finding of report.findings) {
    byKind.set(finding.kind, (byKind.get(finding.kind) ?? 0) + 1);
  }
  const parts = [...byKind.entries()].map(([kind, count]) => `${count} ${kind}`);
  return `Vault has ${report.findings.length} issue(s): ${parts.join(", ")}.`;
}
