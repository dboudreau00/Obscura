/** What the pages show of the index. Plain functions of it, so that they can be tested without a browser. */

import { folderOf, mediumOf, nameOf } from "./paths.ts";
import type { Found, Month } from "./protocol.ts";
import type { Folders } from "./vaultIndex.ts";

/** By the time the storage has got it, which is the only time a vault keeps. What has none comes last. */
const newestFirst = (a: Found, b: Found): number =>
  (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0) || (a.path < b.path ? 1 : a.path > b.path ? -1 : 0);

function* files(folders: Folders): Generator<Found> {
  for (const entries of folders.values()) for (const entry of entries) if (entry.kind === "file") yield entry;
}

/** The newest photos of the whole vault, and how many there are. */
export function latestPhotos(folders: Folders, count: number): { items: Found[]; total: number } {
  const photos = [...files(folders)].filter(({ path }) => mediumOf(path) === "photo").sort(newestFirst);
  return { items: photos.slice(0, count), total: photos.length };
}

/**
 * The month a photo belongs to, as "2026-12".
 *
 * An import and the phone's backup put photos into a folder for the year and one for the month in which they were taken,
 * and that is what somebody looks for. A library of ten years that was imported today would otherwise be one month.
 */
export function monthOf({ path, modifiedAt }: Found): string | null {
  const [, year, month] = /(?:^|\/)((?:19|20)\d\d)\/(0[1-9]|1[0-2])$/.exec(folderOf(path)) ?? [];
  if (year && month) return `${year}-${month}`;
  if (modifiedAt === undefined) return null;
  const date = new Date(modifiedAt);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

/** Every photo and video, the newest month first. */
export function photosByMonth(folders: Folders): Month[] {
  const months = new Map<string | null, Found[]>();
  for (const file of files(folders)) {
    if (!mediumOf(file.path)) continue;
    const month = monthOf(file);
    const items = months.get(month);
    if (items) items.push(file);
    else months.set(month, [file]);
  }
  return [...months]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a < b ? 1 : -1))
    .map(([month, items]) => ({ month, items: items.sort(newestFirst) }));
}

/** Everything that is neither photo nor video. */
export const documents = (folders: Folders): Found[] => [...files(folders)].filter(({ path }) => !mediumOf(path)).sort(newestFirst);

/** How many files are in each folder of a folder, with everything further down. */
export function countFiles(folders: Folders, folder: string): Map<string, number> {
  const counts = new Map<string, number>();
  const above = folder ? `${folder}/` : "";
  for (const [path, entries] of folders) {
    if (!path.startsWith(above) || path === folder) continue;
    const [name] = path.slice(above.length).split("/") as [string];
    counts.set(name, (counts.get(name) ?? 0) + entries.filter((entry) => entry.kind === "file").length);
  }
  return counts;
}

/** "É" typed as one character or as two is the same letter, and so is "é". */
const foldCase = (text: string): string => text.normalize("NFC").toLowerCase();

/** Files and folders with this in their name. */
export function search(folders: Folders, text: string, most: number): { hits: Found[]; more: boolean } {
  const wanted = foldCase(text);
  const hits: Found[] = [];
  for (const entries of folders.values()) {
    for (const entry of entries) {
      if (!foldCase(nameOf(entry.path)).includes(wanted)) continue;
      if (hits.length === most) return { hits, more: true };
      hits.push(entry);
    }
  }
  return { hits, more: false };
}
