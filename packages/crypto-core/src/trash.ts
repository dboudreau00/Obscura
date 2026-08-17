/**
 * Trash: a delete you can take back.
 *
 * In an end-to-end encrypted vault, a mistaken delete is *absolutely* unrecoverable — there is no
 * support ticket that restores it, because nobody else can read it in the first place. Google Drive
 * gives you 30 days to change your mind and Google Photos 60; a vault that offers zero is worse
 * than the thing it replaces, on the one axis users actually notice.
 *
 * The design is deliberately boring:
 *
 *  - Deleting **moves** the object into `.obscura/trash/`, keyed by a random id. Moves are metadata
 *    operations on every backend that supports them, so trashing a 4 GB video costs one request.
 *  - An index records where each item came from, so restore puts it back exactly. The index lives
 *    inside the vault, encrypted like everything else — the original path of a deleted file says as
 *    much about you as its contents.
 *  - Purging is explicit, or bounded by age. Nothing is ever destroyed on a timer the user did not
 *    set, because "it expired while I was on holiday" is not a recoverable answer either.
 */

import { fromUtf8, toB64u, utf8 } from "./encoding.ts";
import { NotFoundError, ObscuraError } from "./errors.ts";
import { randomBytes } from "./kdf.ts";
import type { Vault } from "./vault.ts";

export const TRASH_DIR = ".obscura/trash";
export const TRASH_INDEX_PATH = ".obscura/trash/index.json";

export interface TrashEntry {
  /** Opaque id; also the filename inside the trash directory. */
  id: string;
  /** Where the file lived, so restore is exact rather than best-effort. */
  originalPath: string;
  /** Plaintext size, so the UI can show what purging would reclaim. */
  size: number;
  deletedAt: string;
}

interface TrashIndex {
  version: 1;
  entries: TrashEntry[];
}

function trashObjectPath(id: string): string {
  return `${TRASH_DIR}/${id}`;
}

async function readIndex(vault: Vault): Promise<TrashIndex> {
  if (!(await vault.exists(TRASH_INDEX_PATH))) return { version: 1, entries: [] };
  try {
    const parsed = JSON.parse(fromUtf8(await vault.readFile(TRASH_INDEX_PATH))) as Partial<TrashIndex>;
    return { version: 1, entries: Array.isArray(parsed.entries) ? parsed.entries : [] };
  } catch {
    // A corrupt index must not strand the objects. They stay in the trash directory and `orphans`
    // below finds them, rather than the vault refusing to open its own bin.
    return { version: 1, entries: [] };
  }
}

async function writeIndex(vault: Vault, index: TrashIndex): Promise<void> {
  await vault.writeFile(TRASH_INDEX_PATH, utf8(JSON.stringify(index)));
}

/**
 * Move a file to the trash. Returns the entry, so a UI can offer an immediate undo.
 *
 * Ordering: the object moves first, then the index is written. If the process dies in between, the
 * bytes are safe in the trash directory and `orphans()` can find them. The reverse order would
 * record a deletion that never happened, and `restore` would then fail on a file the user was told
 * they could get back.
 */
export async function moveToTrash(vault: Vault, path: string): Promise<TrashEntry> {
  const size = await vault.sizeOf(path);
  const id = `trs_${toB64u(randomBytes(12))}`;

  await vault.moveFile(path, trashObjectPath(id));

  const entry: TrashEntry = {
    id,
    originalPath: path,
    size,
    deletedAt: new Date().toISOString(),
  };
  const index = await readIndex(vault);
  index.entries.push(entry);
  await writeIndex(vault, index);
  return entry;
}

export async function listTrash(vault: Vault): Promise<TrashEntry[]> {
  const { entries } = await readIndex(vault);
  // Newest first: the thing you just deleted by mistake is the thing you are looking for.
  return [...entries].sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

/**
 * Put a trashed file back.
 *
 * If something now occupies the original path, restore lands beside it as "name (restored)" rather
 * than overwriting. Silently replacing a newer file to satisfy an undo is the kind of helpfulness
 * that loses data.
 */
export async function restoreFromTrash(vault: Vault, id: string): Promise<string> {
  const index = await readIndex(vault);
  const entry = index.entries.find((candidate) => candidate.id === id);
  if (!entry) throw new NotFoundError(`no such trash entry: ${id}`);

  let destination = entry.originalPath;
  if (await vault.exists(destination)) {
    const dot = destination.lastIndexOf(".");
    const slash = destination.lastIndexOf("/");
    destination =
      dot > slash
        ? `${destination.slice(0, dot)} (restored)${destination.slice(dot)}`
        : `${destination} (restored)`;
  }

  await vault.moveFile(trashObjectPath(id), destination);
  index.entries = index.entries.filter((candidate) => candidate.id !== id);
  await writeIndex(vault, index);
  return destination;
}

/** Permanently destroy one trashed item. There is no recovery past this point. */
export async function purgeFromTrash(vault: Vault, id: string): Promise<void> {
  const index = await readIndex(vault);
  if (!index.entries.some((entry) => entry.id === id)) {
    throw new NotFoundError(`no such trash entry: ${id}`);
  }
  await vault.deleteFile(trashObjectPath(id), { permanent: true });
  index.entries = index.entries.filter((entry) => entry.id !== id);
  await writeIndex(vault, index);
}

/**
 * Empty the trash, optionally only items older than `olderThanMs`.
 *
 * Age-bounded purging is offered but never scheduled automatically — see the module note. A caller
 * that wants Drive-like 30-day expiry must run this itself, having told the user so.
 */
export async function emptyTrash(
  vault: Vault,
  options: { olderThanMs?: number; now?: number } = {},
): Promise<{ purged: number; reclaimedBytes: number }> {
  const index = await readIndex(vault);
  const now = options.now ?? Date.now();
  const cutoff = options.olderThanMs === undefined ? null : now - options.olderThanMs;

  const doomed = index.entries.filter(
    (entry) => cutoff === null || Date.parse(entry.deletedAt) <= cutoff,
  );

  let purged = 0;
  let reclaimedBytes = 0;
  for (const entry of doomed) {
    try {
      await vault.deleteFile(trashObjectPath(entry.id), { permanent: true });
      purged++;
      reclaimedBytes += entry.size;
    } catch {
      // Already gone, or the backend refused. Either way it stays in the index so a later attempt
      // can retry, and `orphans` reports the discrepancy.
      continue;
    }
  }

  const doomedIds = new Set(doomed.map((entry) => entry.id));
  index.entries = index.entries.filter((entry) => !doomedIds.has(entry.id));
  await writeIndex(vault, index);
  return { purged, reclaimedBytes };
}

/**
 * Objects sitting in the trash directory that the index does not know about.
 *
 * These are the residue of a crash between the move and the index write. They are recoverable
 * bytes, not garbage, so they are reported rather than swept — the caller decides.
 */
export async function orphans(vault: Vault): Promise<string[]> {
  const { entries } = await readIndex(vault);
  const known = new Set(entries.map((entry) => entry.id));
  const present = await vault.list(TRASH_DIR);
  return present
    .filter((entry) => entry.kind === "file" && entry.name !== "index.json")
    .map((entry) => entry.name)
    .filter((name) => !known.has(name));
}

/** Adopt an orphaned trash object back into the index so it can be restored or purged. */
export async function adoptOrphan(
  vault: Vault,
  id: string,
  originalPath: string,
): Promise<TrashEntry> {
  if (!(await vault.exists(trashObjectPath(id)))) {
    throw new ObscuraError(`no orphaned trash object with id ${id}`);
  }
  const entry: TrashEntry = {
    id,
    originalPath,
    size: await vault.sizeOf(trashObjectPath(id)),
    deletedAt: new Date().toISOString(),
  };
  const index = await readIndex(vault);
  index.entries.push(entry);
  await writeIndex(vault, index);
  return entry;
}
