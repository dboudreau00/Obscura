/**
 * Everything in the open vault by name, for whatever has to look at all of it: the search, the latest photos, the pages
 * of photos and documents, and the number of files in a folder.
 *
 * It is read when somebody asks for the first time. After that it follows what this tab changes, by reading only the
 * folders that were touched. What other tabs and devices do is noticed by reading everything again, at most once a
 * minute and behind the back of whoever asks: they get what is known at once, and are told if there was news.
 */

import { INTERNAL_DIR, isAboutTheObject, type DirEntry, type Vault } from "@obscura/crypto-core";

import { folderOf, join } from "./paths.ts";
import type { Found } from "./protocol.ts";

/** What is directly in each folder, by the path of the folder. */
export type Folders = ReadonlyMap<string, readonly Found[]>;

const GOOD_FOR_MS = 60_000;

const found = (folder: string, entries: DirEntry[]): Found[] =>
  entries.map(({ name, kind, size, modifiedAt }) => ({ path: join(folder, name), kind, size, modifiedAt }));

export class VaultIndex {
  private readonly vault: Vault;
  private readonly onNews: () => void;
  private readonly now: () => number;

  private folders: Map<string, readonly Found[]> | null = null;
  private readAt = 0;
  /** Paths at which something has appeared, gone or become another thing since the folders were read. */
  private touched = new Set<string>();
  /** The same, since a second reading has begun that may or may not have seen it. */
  private touchedMeanwhile: Set<string> | null = null;
  /** Whoever reads or changes the folders waits for the one before. */
  private turn: Promise<unknown> = Promise.resolve();

  /** `onNews` is called when reading again has brought up something that this tab did not know. */
  constructor(vault: Vault, onNews: () => void, now: () => number = () => performance.now()) {
    this.vault = vault;
    this.onNews = onNews;
    this.now = now;
  }

  /** Something may be different at this path: a file or a folder that was stored, moved, deleted or brought back. */
  touch(path: string): void {
    this.touched.add(path);
    this.touchedMeanwhile?.add(path);
  }

  /** After something that may have changed anything. */
  forget(): void {
    this.touchedMeanwhile = null; // and what is being read at the moment is out of date as well
    void this.inTurn(async () => {
      this.folders = null;
    });
  }

  /** All folders as they are now, as far as this tab can know. */
  read(): Promise<Folders> {
    return this.inTurn(async () => {
      const known = this.folders;
      if (!known || this.touched.size > 0) {
        // Once, and not until nothing is touched any more: during a long upload that would never be. Whatever comes in
        // the meantime is for the next one who asks, and somebody does when the upload is done.
        this.folders = null; // unless it goes well: half of it would be worse than reading everything the next time
        this.folders = (known && (await this.follow(known))) ?? (await this.start());
      }
      if (this.now() - this.readAt > GOOD_FOR_MS) this.readAgain();
      return this.folders as Folders;
    });
  }

  private inTurn<T>(task: () => Promise<T>): Promise<T> {
    const result = this.turn.then(task);
    this.turn = result.catch(() => {});
    return result;
  }

  private async start(): Promise<Map<string, readonly Found[]>> {
    this.touched.clear();
    const folders = await this.readAll();
    this.readAt = this.now();
    return folders;
  }

  private async readAll(): Promise<Map<string, readonly Found[]>> {
    const folders = new Map<string, readonly Found[]>();
    for await (const { path, entries } of this.vault.walk()) folders.set(path, found(path, entries));
    return folders;
  }

  private readAgain(): void {
    this.readAt = this.now(); // whatever comes of it, not again within a minute
    const meanwhile = (this.touchedMeanwhile = new Set());
    this.readAll()
      .then((fresh) =>
        this.inTurn(async () => {
          if (this.touchedMeanwhile !== meanwhile) return;
          const news = this.folders !== null && !same(this.folders, fresh);
          this.folders = fresh;
          for (const path of meanwhile) this.touched.add(path);
          if (news) this.onNews();
        }),
      )
      .catch(() => {
        // Locked, or the storage is away for the moment. What is known goes on being good enough.
      })
      .finally(() => {
        if (this.touchedMeanwhile === meanwhile) this.touchedMeanwhile = null;
      });
  }

  /**
   * Read the folders in which something was touched, and everything in folders that were not known before. Null when one
   * of them is gone, which another tab must have done: then it is not known what else is different.
   */
  private async follow(folders: Map<string, readonly Found[]>): Promise<Map<string, readonly Found[]> | null> {
    const paths = [...this.touched];
    this.touched.clear();
    const stale = new Set<string>();
    for (const path of paths) {
      // A folder may be another one by now that has only the name in common.
      if (folders.has(path)) drop(folders, path);
      let folder = folderOf(path);
      while (folder && !folders.has(folder)) folder = folderOf(folder);
      stale.add(folder);
    }
    try {
      for (const folder of stale) if (folders.has(folder)) await this.readFolder(folders, folder);
      return folders;
    } catch (error) {
      if (isAboutTheObject(error)) return null;
      throw error;
    }
  }

  private async readFolder(folders: Map<string, readonly Found[]>, folder: string): Promise<void> {
    const before = folders.get(folder) ?? [];
    const listed = await this.vault.list(folder);
    const entries = found(folder, folder === "" ? listed.filter(({ name }) => name !== INTERNAL_DIR) : listed);
    folders.set(folder, entries);
    const children = new Set(entries.filter((entry) => entry.kind === "directory").map((entry) => entry.path));
    for (const { kind, path } of before) if (kind === "directory" && !children.has(path)) drop(folders, path);
    for (const child of children) {
      if (folders.has(child)) continue;
      for await (const { path, entries } of this.vault.walk(child)) folders.set(path, found(path, entries));
    }
  }
}

function drop(folders: Map<string, unknown>, folder: string): void {
  for (const path of [...folders.keys()]) if (path === folder || path.startsWith(`${folder}/`)) folders.delete(path);
}

function same(one: Folders, other: Folders): boolean {
  if (one.size !== other.size) return false;
  for (const [folder, entries] of one) {
    const others = other.get(folder);
    if (!others || others.length !== entries.length) return false;
    for (const [i, entry] of entries.entries()) {
      const twin = others[i] as Found;
      if (entry.path !== twin.path || entry.kind !== twin.kind || entry.size !== twin.size || entry.modifiedAt !== twin.modifiedAt) return false;
    }
  }
  return true;
}
