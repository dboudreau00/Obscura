/**
 * A vault in a folder, through the browser's file system API.
 *
 * One class for both homes a browser can offer, because they are the same API: a folder the person picked,
 * laid out exactly like the desktop app lays it out, and the browser's own private storage.
 *
 * What it has to get right is that nothing half finished ever has the name of an object. A tab can be closed
 * at any moment, and a file created through this API exists, empty, before the first byte is written. So a new
 * object is written next to its place under a name that every Obscura client ignores, and gets its own name
 * when it is complete. Where a browser cannot rename files it is written in place, and that is why an empty
 * file counts as no file everywhere below: an object is never shorter than its header.
 */

import {
  NameTakenError,
  NotFoundError,
  ObscuraError,
  StorageFullError,
  StorageUnavailableError,
  blobStream,
  type ByteStream,
  type StorageBackend,
  type StoredObject,
} from "@obscura/crypto-core";

/**
 * Chrome on Windows cannot open a file whose full path has 260 characters or more, although it lists it and
 * every other client opens it. The page never learns the full path, so all it can do is recognise the case.
 */
export class PathTooLongError extends ObscuraError {
  override readonly code: string = "path-too-long";
  constructor() {
    super(
      "The path of this file is too long for the browser. Give it a shorter name, or keep the vault in a folder " +
        "nearer to the top of the drive. The desktop app can open it where it is.",
    );
  }
}

/** Not in the type library: `move` is in every browser that has the API, but not in the standard. */
type Movable = FileSystemFileHandle & { move?: (parent: FileSystemDirectoryHandle, name: string) => Promise<void> };

/** Leftovers of writes that were cut off: ours, and the ones Chrome makes behind the scenes. */
const isLeftover = (name: string): boolean => name.endsWith(".tmp") || name.endsWith(".crswap");

const isMissing = (error: unknown): boolean => error instanceof DOMException && error.name === "NotFoundError";

/** Files looked at side by side while listing. One at a time takes seconds for a large vault. */
const LIST_LANES = 64;

function split(path: string): { folders: string[]; name: string } {
  const folders = path.split("/").filter(Boolean);
  const name = folders.pop();
  if (!name) throw new ObscuraError("an object needs a name");
  return { folders, name };
}

export class HandleBackend implements StorageBackend {
  readonly kind: "folder" | "browser";
  private readonly root: FileSystemDirectoryHandle;
  /** Whether this browser renames files in this kind of folder. Known after the first one. */
  private renames: boolean | null = null;

  constructor(kind: "folder" | "browser", root: FileSystemDirectoryHandle) {
    this.kind = kind;
    this.root = root;
  }

  // ── errors ─────────────────────────────────────────────────────────────────

  /** What a refusal of the browser means for the person looking at the screen. */
  private translate(error: unknown): unknown {
    if (!(error instanceof DOMException)) return error;
    switch (error.name) {
      case "NotAllowedError":
      case "SecurityError":
        return new StorageUnavailableError(
          "The browser may no longer use the folder of this vault. Open the vault again and allow it.",
        );
      case "QuotaExceededError":
        return new StorageFullError(
          this.kind === "browser"
            ? "This browser has no room left for the vault. Nothing more was stored."
            : "The disk is full. Nothing more was stored.",
        );
      case "NoModificationAllowedError":
        return new ObscuraError("Another program is using this file. Try again in a moment.");
      case "NotReadableError":
        return new ObscuraError("The browser could not read this file. Another program may be using it.");
      default:
        return new ObscuraError(`The browser could not do that (${error.name}: ${error.message}).`);
    }
  }

  /** A vault folder that is gone must never look like an empty one. */
  private async assertRoot(): Promise<void> {
    try {
      for await (const _ of this.root.entries()) break;
    } catch (error) {
      if (!isMissing(error)) throw this.translate(error);
      throw new StorageUnavailableError(
        this.kind === "browser"
          ? "This browser no longer has the storage of this vault. It may have been cleared with the site's data."
          : `The folder "${this.root.name}" is not there any more. Was it moved or renamed, or is a drive unplugged?`,
      );
    }
  }

  // ── finding things ─────────────────────────────────────────────────────────

  /** A folder below the root. Null when there is none and it is not to be created. */
  private async folder(segments: string[], create: boolean): Promise<FileSystemDirectoryHandle | null> {
    let dir = this.root;
    for (const segment of segments) {
      try {
        dir = await dir.getDirectoryHandle(segment, { create });
      } catch (error) {
        if (!isMissing(error)) throw this.translate(error);
        await this.assertRoot();
        if (create) throw new PathTooLongError();
        return null;
      }
    }
    return dir;
  }

  private async file(path: string): Promise<File | null> {
    const { folders, name } = split(path);
    const dir = await this.folder(folders, false);
    const file = dir ? await this.open(dir, name) : null;
    if (file || !dir) return file;
    await this.assertRoot();
    // The vault file is the one that decides whether there is a vault here at all.
    if (folders.length === 0 && (await this.isListed(dir, name))) throw new PathTooLongError();
    return null;
  }

  private async open(dir: FileSystemDirectoryHandle, name: string): Promise<File | null> {
    try {
      const file = await (await dir.getFileHandle(name)).getFile();
      return file.size > 0 ? file : null;
    } catch (error) {
      if (isMissing(error)) return null;
      throw this.translate(error);
    }
  }

  /** Whether a file that cannot be opened is there all the same. */
  private async isListed(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
    for await (const [listed, handle] of dir.entries()) {
      if (listed === name && handle.kind === "file") {
        return (handle as FileSystemFileHandle).getFile().then(
          () => false, // it opens after all, so it is an empty one
          isMissing,
        );
      }
    }
    return false;
  }

  // ── StorageBackend ─────────────────────────────────────────────────────────

  async get(path: string, range?: { start: number; end: number }): Promise<Uint8Array> {
    for (let attempt = 1; ; attempt++) {
      const file = await this.file(path);
      if (!file) {
        const { folders, name } = split(path);
        const dir = await this.folder(folders, false);
        if (dir && (await this.isListed(dir, name))) throw new PathTooLongError();
        throw new NotFoundError(`no such object: ${path}`);
      }
      try {
        return new Uint8Array(await (range ? file.slice(range.start, range.end + 1) : file).arrayBuffer());
      } catch (error) {
        // Replaced between being opened and being read, by another tab or a sync tool. The next look finds
        // the new one.
        if (attempt === 3) throw this.translate(error);
      }
    }
  }

  async stat(path: string): Promise<{ size: number } | null> {
    const file = await this.file(path);
    return file ? { size: file.size } : null;
  }

  async list(prefix: string): Promise<string[]> {
    return (await this.listObjects(prefix)).map((object) => object.path);
  }

  async listObjects(prefix: string): Promise<StoredObject[]> {
    const base = prefix.split("/").filter(Boolean);
    const top = await this.folder(base, false);
    if (!top) return [];
    const out: StoredObject[] = [];

    const look = async (path: string, handle: FileSystemFileHandle): Promise<void> => {
      try {
        const file = await handle.getFile();
        if (file.size > 0) out.push({ path, size: file.size, modifiedAt: file.lastModified });
      } catch (error) {
        // Listed and yet not there: deleted this moment, or too long a path. The vault should show it, and
        // opening it says what is wrong.
        if (!isMissing(error)) throw error;
        out.push({ path });
      }
    };
    const walk = async (dir: FileSystemDirectoryHandle, at: string[]): Promise<void> => {
      let batch: Promise<void>[] = [];
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === "directory") {
          await walk(handle as FileSystemDirectoryHandle, [...at, name]);
        } else if (!isLeftover(name)) {
          batch.push(look([...at, name].join("/"), handle as FileSystemFileHandle));
          if (batch.length === LIST_LANES) {
            await Promise.all(batch);
            batch = [];
          }
        }
      }
      await Promise.all(batch);
    };
    try {
      await walk(top, base);
    } catch (error) {
      if (isMissing(error)) await this.assertRoot();
      throw this.translate(error);
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async put(path: string, data: Uint8Array): Promise<void> {
    await this.store(path, data.length, [data], false);
  }

  async putStream(path: string, size: number, source: ByteStream): Promise<void> {
    await this.store(path, size, source, false);
  }

  async create(path: string, size: number, source: ByteStream): Promise<boolean> {
    return this.store(path, size, source, true);
  }

  async delete(path: string): Promise<void> {
    const { folders, name } = split(path);
    const dir = await this.folder(folders, false);
    if (!dir) return;
    try {
      await dir.removeEntry(name);
    } catch (error) {
      if (!isMissing(error)) throw this.translate(error);
      await this.assertRoot();
      if (await this.isListed(dir, name)) throw new PathTooLongError();
    }
  }

  async move(from: string, to: string): Promise<void> {
    const source = split(from);
    const target = split(to);
    const file = await this.file(from);
    if (!file) throw new NotFoundError(`no such object: ${from}`);
    const [sourceDir, targetDir] = [await this.folder(source.folders, false), await this.folder(target.folders, true)];

    if (sourceDir && targetDir && this.renames !== false) {
      const handle = await sourceDir.getFileHandle(source.name).catch((error: unknown) => {
        throw this.translate(error);
      });
      const outcome = await this.giveName(handle, targetDir, target.name, to, true);
      if (outcome === "taken") throw new NameTakenError(target.name);
      if (outcome === "done") return;
    }
    if (!(await this.create(to, file.size, blobStream(file)))) throw new NameTakenError(target.name);
    await this.delete(from);
  }

  // ── writing ────────────────────────────────────────────────────────────────

  /** Store an object, whole or not at all. False when `onlyIfAbsent` and there is one already. */
  private async store(path: string, size: number, source: ByteStream, onlyIfAbsent: boolean): Promise<boolean> {
    const { folders, name } = split(path);
    const dir = (await this.folder(folders, true)) as FileSystemDirectoryHandle;
    const existing = await this.open(dir, name);
    // Asked before gigabytes are written, and once more at the end, when it counts.
    if (existing && onlyIfAbsent) return false;

    try {
      // Replacing an object in place is safe: the browser writes to a file of its own and swaps on close.
      const stored =
        existing || this.renames === false
          ? await this.writeInPlace(dir, name, path, size, source, onlyIfAbsent)
          : await this.writeAside(dir, name, path, size, source, onlyIfAbsent);
      // An object that cannot be opened again is no use to anybody, whatever the browser said about storing it.
      if (stored && (await this.open(dir, name))?.size !== size) throw new PathTooLongError();
      return stored;
    } catch (error) {
      if (!isMissing(error)) throw this.translate(error);
      await this.assertRoot();
      throw new PathTooLongError();
    }
  }

  /** Under a name nobody looks at, then renamed. */
  private async writeAside(
    dir: FileSystemDirectoryHandle,
    name: string,
    path: string,
    size: number,
    source: ByteStream,
    onlyIfAbsent: boolean,
  ): Promise<boolean> {
    const aside = `.tmp-${crypto.randomUUID()}.tmp`;
    const handle = await this.write(dir, aside, size, source);
    let renamed = false;
    try {
      const outcome = await this.giveName(handle, dir, name, path, onlyIfAbsent);
      renamed = outcome === "done";
      // The first rename in this folder may show that the browser does not do them here.
      if (outcome !== "cannot") return renamed;
      return await this.writeInPlace(dir, name, path, size, blobStream(await handle.getFile()), onlyIfAbsent);
    } finally {
      if (!renamed) await dir.removeEntry(aside).catch(() => {});
    }
  }

  /**
   * Give a finished file its name, unless somebody else has taken it.
   *
   * The lock is for other tabs of this browser. It is held for a rename only, never while data is written.
   */
  private giveName(
    handle: FileSystemFileHandle,
    dir: FileSystemDirectoryHandle,
    name: string,
    path: string,
    onlyIfAbsent: boolean,
  ): Promise<"done" | "taken" | "cannot"> {
    return this.alone(path, async () => {
      if (onlyIfAbsent && (await this.open(dir, name))) return "taken";
      const { move } = handle as Movable;
      if (typeof move !== "function") {
        this.renames = false;
        return "cannot";
      }
      try {
        await move.call(handle, dir, name);
      } catch (error) {
        // Once it has worked, a failure is about this file. Before that it is about this browser.
        if (this.renames === true) throw error;
        this.renames = false;
        return "cannot";
      }
      this.renames = true;
      return "done";
    });
  }

  /** The way without renaming. The file shows up empty at first, and is complete or untouched at the end. */
  private async writeInPlace(
    dir: FileSystemDirectoryHandle,
    name: string,
    path: string,
    size: number,
    source: ByteStream,
    onlyIfAbsent: boolean,
  ): Promise<boolean> {
    let stored = true;
    await this.write(dir, name, size, source, (close, abort) =>
      this.alone(path, async () => {
        if (onlyIfAbsent && (await this.open(dir, name))) {
          stored = false;
          await abort();
        } else {
          await close();
        }
      }),
    );
    return stored;
  }

  /** Write a file from a source of known length. On any failure there is nothing left of it. */
  private async write(
    dir: FileSystemDirectoryHandle,
    name: string,
    size: number,
    source: ByteStream,
    finish: (close: () => Promise<void>, abort: () => Promise<void>) => Promise<void> = (close) => close(),
  ): Promise<FileSystemFileHandle> {
    const handle = await dir.getFileHandle(name, { create: true });
    const stream = await handle.createWritable();
    try {
      // Ask for the room before a byte is read. Chrome does not always give the reason when it runs out in the middle
      // of the data, and nobody wants to hear about it after two gigabytes. In a folder there is no such limit.
      if (this.kind === "browser") await stream.truncate(size);
      let written = 0;
      for await (const part of source) {
        written += part.length;
        if (written > size) break;
        await stream.write(part as Uint8Array<ArrayBuffer>);
      }
      if (written !== size) throw new ObscuraError(`${written} bytes instead of the ${size} that were announced`);
      await finish(
        () => stream.close(),
        () => stream.abort(),
      );
    } catch (error) {
      await stream.abort().catch(() => {});
      await this.removeIfEmpty(dir, name);
      throw error;
    }
    return handle;
  }

  /** The browser refuses to remove a file that another tab is writing, so this cannot take one away from it. */
  private async removeIfEmpty(dir: FileSystemDirectoryHandle, name: string): Promise<void> {
    try {
      const { size } = await (await dir.getFileHandle(name)).getFile();
      if (size === 0) await dir.removeEntry(name);
    } catch {
      // Not there, or in use. Empty files count as no files.
    }
  }

  private alone<T>(path: string, task: () => Promise<T>): Promise<T> {
    return navigator.locks.request(`obscura:object:${path}`, task) as Promise<T>;
  }

  /**
   * Remove what interrupted writes have left behind, up to gigabytes that nobody would ever find.
   *
   * Only for the browser's own storage, and only while nobody is writing. In a shared folder a file like that
   * may belong to the desktop app, which is in the middle of something.
   */
  async sweep(): Promise<number> {
    let removed = 0;
    const walk = async (dir: FileSystemDirectoryHandle): Promise<void> => {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === "directory") await walk(handle as FileSystemDirectoryHandle);
        else if (isLeftover(name) || (await (handle as FileSystemFileHandle).getFile()).size === 0) {
          await dir.removeEntry(name).then(
            () => removed++,
            () => {},
          );
        }
      }
    };
    await walk(this.root);
    return removed;
  }
}
