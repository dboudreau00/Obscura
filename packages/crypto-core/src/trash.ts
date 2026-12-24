/**
 * Trash: a delete you can take back. Spec §7.6.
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
 *  - Each item has its own small record of where it came from. It lives inside the vault, encrypted like
 *    everything else — the original path of a deleted file says as much about you as its contents.
 *  - Purging is explicit. Nothing is ever destroyed on a timer the user did not set, because "it expired
 *    while I was on holiday" is not a recoverable answer either.
 *
 * Versions before 0.6 kept one `index.json` for the whole folder. Two deletes at once each read it, added
 * their own entry and wrote it back, and the slower one won: the other file was in the trash with nothing
 * to say so. One failed read did worse and replaced the index with an empty one. A record per item has
 * nothing to race over. The old index is still read, never written.
 */

import { fromUtf8, toB64u, utf8 } from "./encoding.ts";
import { FormatError, IntegrityError, NotFoundError, ObscuraError, stopsTheBatch } from "./errors.ts";
import { randomBytes } from "./kdf.ts";
import type { DirEntry } from "./types.ts";
import { INTERNAL_DIR, splitPath, type Vault } from "./vault.ts";

export const TRASH_DIR = `${INTERNAL_DIR}/trash`;
/** Where a file goes when nobody remembers where it was. */
export const RECOVERED_DIR = "Recovered";

const RECORD_SUFFIX = ".json";
const LEGACY_INDEX = "index.json";
/** Records fetched at the same time. Enough to hide the latency of a remote store, gentle on its limits. */
const PARALLEL_READS = 6;

export interface TrashEntry {
  /** Opaque id; also the filename inside the trash directory. */
  id: string;
  /** Where the file lived. Null when its record is lost: the file is intact, only its name is not known. */
  originalPath: string | null;
  /** Plaintext size, so the UI can show what purging would reclaim. */
  size: number;
  /** ISO 8601. Null when the record is lost. */
  deletedAt: string | null;
}

function itemPath(id: string): string {
  return `${TRASH_DIR}/${id}`;
}

function recordPath(id: string): string {
  return `${TRASH_DIR}/${id}${RECORD_SUFFIX}`;
}

/** True for errors that mean "this record is damaged or gone", as opposed to "the storage did not answer". */
function isLostRecord(error: unknown): boolean {
  return error instanceof NotFoundError || error instanceof IntegrityError || error instanceof FormatError;
}

/**
 * Read one JSON file of the trash folder, or null when it is damaged or gone.
 *
 * Every other failure is passed on. "The storage did not answer" taken for "nothing here" is how the trash
 * used to forget what was in it.
 */
async function readJson(vault: Vault, path: string): Promise<Record<string, unknown> | null> {
  let bytes: Uint8Array;
  try {
    bytes = await vault.readFile(path);
  } catch (error) {
    if (isLostRecord(error)) return null;
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(fromUtf8(bytes));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The usable part of a record. A vault can be shared, so what is in one is not taken on trust. */
function parseRecord(id: string, raw: unknown): TrashEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { originalPath, size, deletedAt } = raw as Record<string, unknown>;
  if (typeof originalPath !== "string" || splitPath(originalPath).length === 0) return null;
  return {
    id,
    originalPath,
    size: typeof size === "number" && size >= 0 ? size : 0,
    deletedAt: typeof deletedAt === "string" && !Number.isNaN(Date.parse(deletedAt)) ? deletedAt : null,
  };
}

async function readLegacyIndex(vault: Vault): Promise<Map<string, TrashEntry>> {
  const known = new Map<string, TrashEntry>();
  const index = await readJson(vault, `${TRASH_DIR}/${LEGACY_INDEX}`);
  if (!Array.isArray(index?.entries)) return known;
  for (const raw of index.entries as unknown[]) {
    const id = (raw as { id?: unknown } | null)?.id;
    const entry = typeof id === "string" ? parseRecord(id, raw) : null;
    if (entry) known.set(entry.id, entry);
  }
  return known;
}

/** Plaintext size, or 0 for a file so damaged that its header does not open. It still has to be deletable. */
async function sizeOrZero(vault: Vault, path: string): Promise<number> {
  try {
    return await vault.sizeOf(path);
  } catch (error) {
    if (error instanceof IntegrityError || error instanceof FormatError) return 0;
    throw error;
  }
}

/** Remove a record whose file is gone. A record without a file is ignored, so failing here costs nothing. */
async function dropRecord(vault: Vault, id: string): Promise<void> {
  await vault.deleteFile(recordPath(id), { permanent: true }).catch(() => {});
}

/** Look up one item without reading the records of all the others. */
async function find(vault: Vault, id: string): Promise<TrashEntry> {
  // The id comes back from a UI and becomes part of a path, so it has to be a plain name.
  if (!/^[\w-]+$/.test(id) || !(await vault.exists(itemPath(id)))) {
    throw new NotFoundError("That item is not in the trash any more.");
  }
  const record = parseRecord(id, await readJson(vault, recordPath(id)));
  if (record) return record;
  const legacy = (await readLegacyIndex(vault)).get(id);
  return legacy ?? { id, originalPath: null, size: await sizeOrZero(vault, itemPath(id)), deletedAt: null };
}

/**
 * Move a file to the trash. Returns the entry, so a UI can offer an immediate undo.
 *
 * Ordering: the record is written first, then the file moves. If the process dies in between, the file is
 * still where it was and the record describes nothing, which readers ignore. The reverse order would leave a
 * file in the trash that nobody can name.
 */
export async function moveToTrash(vault: Vault, path: string): Promise<TrashEntry> {
  const entry: TrashEntry = {
    id: `trs_${toB64u(randomBytes(12))}`,
    originalPath: splitPath(path).join("/"),
    size: await sizeOrZero(vault, path),
    deletedAt: new Date().toISOString(),
  };
  await vault.writeFile(recordPath(entry.id), utf8(JSON.stringify({ version: 1, ...entry })), "replace");
  try {
    await vault.moveFile(path, itemPath(entry.id));
  } catch (error) {
    // Tidy up only when the file is known to have stayed. An answer lost on the way back is not a move that
    // failed, and dropping the record then would lose the name of a file that did move.
    const landed = await vault.exists(itemPath(entry.id)).catch(() => null);
    if (landed === false) await dropRecord(vault, entry.id);
    throw error;
  }
  return entry;
}

/**
 * Move a folder's files to the trash and remove the folder.
 *
 * Anything in it that cannot be read keeps its folder in place: without the folder nobody could get at it
 * again, and a conflict copy is often a complete file. `keptFolders` names the ones that stayed.
 */
export async function trashFolder(
  vault: Vault,
  path: string,
): Promise<{ entries: TrashEntry[]; keptFolders: string[] }> {
  const entries: TrashEntry[] = [];
  const keptFolders: string[] = [];

  const empty = async (folder: string): Promise<void> => {
    let keep = false;
    for (let round = 0; ; round++) {
      const found = await vault.listDetailed(folder);
      const waiting = found.entries.filter(
        (entry) => entry.kind === "file" || !keptFolders.includes(`${folder}/${entry.name}`),
      );
      keep = found.unreadable.length > 0 || waiting.length < found.entries.length;
      // Listed again after everything has moved, because another device may have added a file meanwhile.
      if (waiting.length === 0) break;
      if (round > 50) throw new ObscuraError(`${folder} keeps getting new files. Try again later.`);
      for (const entry of waiting) {
        const child = `${folder}/${entry.name}`;
        if (entry.kind === "file") entries.push(await moveToTrash(vault, child));
        else await empty(child);
      }
    }
    if (keep) keptFolders.push(folder);
    else await vault.removeFolder(folder);
  };

  await empty(splitPath(path).join("/"));
  return { entries, keptFolders };
}

/** Run `work` over `items`, a few at a time. The first failure stops the rest and is the one reported. */
async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const lane = async (): Promise<void> => {
    while (next < items.length && !failed) {
      try {
        await work(items[next++] as T);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_READS, items.length) }, lane));
}

/** Newest first: the thing you just deleted by mistake is the thing you are looking for. */
function byNewest(a: TrashEntry, b: TrashEntry): number {
  const at = (entry: TrashEntry) => (entry.deletedAt ? Date.parse(entry.deletedAt) : 0);
  return at(b) - at(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export async function listTrash(vault: Vault): Promise<TrashEntry[]> {
  let stored: DirEntry[];
  try {
    stored = await vault.list(TRASH_DIR);
  } catch (error) {
    if (error instanceof NotFoundError) return []; // nothing was ever deleted
    throw error;
  }
  const files = stored.filter((entry) => entry.kind === "file");
  const records = new Set(files.map((file) => file.name).filter((name) => name.endsWith(RECORD_SUFFIX)));
  const items = files.filter((file) => !file.name.endsWith(RECORD_SUFFIX));
  const legacy = records.has(LEGACY_INDEX) ? await readLegacyIndex(vault) : new Map<string, TrashEntry>();

  const entries: TrashEntry[] = [];
  await inParallel(items, async ({ name: id, size }) => {
    const raw = records.has(`${id}${RECORD_SUFFIX}`) ? await readJson(vault, recordPath(id)) : null;
    entries.push(
      parseRecord(id, raw) ??
        legacy.get(id) ?? {
          id,
          originalPath: null,
          size: size ?? (await sizeOrZero(vault, itemPath(id))),
          deletedAt: null,
        },
    );
  });
  return entries.sort(byNewest);
}

/**
 * Put a trashed file back. Answers with the path it went to.
 *
 * If something now occupies the original path, restore lands beside it under the next free name rather
 * than overwriting. Silently replacing a newer file to satisfy an undo is the kind of helpfulness
 * that loses data.
 */
export async function restoreFromTrash(vault: Vault, id: string): Promise<string> {
  const { originalPath } = await find(vault, id);
  const fallback = `${RECOVERED_DIR}/${id}`;
  let restored: string;
  try {
    restored = await vault.moveFile(itemPath(id), originalPath ?? fallback, "rename");
  } catch (error) {
    // A record can name a path this version would refuse to write. The file matters more than the name.
    if (originalPath === null || !(error instanceof FormatError)) throw error;
    restored = await vault.moveFile(itemPath(id), fallback, "rename");
  }
  await dropRecord(vault, id);
  return restored;
}

/** Permanently destroy one trashed item. There is no recovery past this point. */
export async function purgeFromTrash(vault: Vault, id: string): Promise<void> {
  await find(vault, id);
  await vault.deleteFile(itemPath(id), { permanent: true });
  await dropRecord(vault, id);
}

/**
 * Empty the trash, optionally only items older than `olderThanMs`.
 *
 * An item that could not be deleted stays in the trash with its record, and is counted. Age-bounded purging
 * is offered but never scheduled automatically — see the module note. A caller that wants Drive-like
 * 30-day expiry must run this itself, having told the user so. Items of unknown age are left alone by it.
 */
export async function emptyTrash(
  vault: Vault,
  options: { olderThanMs?: number; now?: number } = {},
): Promise<{ purged: number; reclaimedBytes: number; failed: number }> {
  const cutoff = options.olderThanMs === undefined ? null : (options.now ?? Date.now()) - options.olderThanMs;
  let purged = 0;
  let reclaimedBytes = 0;
  let failed = 0;
  for (const entry of await listTrash(vault)) {
    if (cutoff !== null && (entry.deletedAt === null || Date.parse(entry.deletedAt) > cutoff)) continue;
    try {
      await vault.deleteFile(itemPath(entry.id), { permanent: true });
    } catch (error) {
      if (stopsTheBatch(error)) throw error;
      failed++;
      continue;
    }
    await dropRecord(vault, entry.id);
    purged++;
    reclaimedBytes += entry.size;
  }
  return { purged, reclaimedBytes, failed };
}
