/** What was dropped or picked, with the folders it came in. */

import type { UploadItem } from "./protocol.ts";

export interface Gathered {
  items: UploadItem[];
  /** Folders with nothing in them, which would otherwise be lost. */
  folders: string[];
}

const join = (folder: string, name: string): string => (folder ? `${folder}/${name}` : name);

/** Files from a file field. A folder field gives the path inside the folder along with each. */
export function gatherPicked(files: FileList | null, into: string): Gathered {
  return {
    items: Array.from(files ?? [], (file) => ({ file, path: join(into, file.webkitRelativePath || file.name) })),
    folders: [],
  };
}

/**
 * Files and folders from a drop.
 *
 * `webkitGetAsEntry` is the only way to see inside a dropped folder. Every entry has to be asked for before the
 * first `await`: the browser empties the list as soon as the event is over.
 */
export async function gatherDropped(transfer: DataTransfer, into: string): Promise<Gathered> {
  const entries = Array.from(transfer.items, (item) => item.webkitGetAsEntry?.()).filter((entry) => entry != null);
  const plain = Array.from(transfer.files);
  if (entries.length === 0) return { items: plain.map((file) => ({ file, path: join(into, file.name) })), folders: [] };

  const out: Gathered = { items: [], folders: [] };
  const walk = async (entry: FileSystemEntry, folder: string): Promise<void> => {
    const path = join(folder, entry.name);
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      out.items.push({ file, path });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    let any = false;
    // readEntries returns at most 100 at a time and must be called until it returns empty.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (batch.length === 0) break;
      any = true;
      for (const child of batch) await walk(child, path);
    }
    if (!any) out.folders.push(path);
  };
  for (const entry of entries) await walk(entry, into);
  return out;
}
