/**
 * Local filesystem backend.
 *
 * Useful in its own right (encrypt to an SD card or a NAS mount) and as the thing that makes the
 * rest of the product testable in CI without Google credentials.
 */

import { mkdir, open, readdir, readFile, rename, rm, stat, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join, posix, resolve, sep } from "node:path";

import { toB64u } from "../encoding.ts";
import { NotFoundError, ObscuraError, StorageUnavailableError } from "../errors.ts";
import { randomBytes } from "../kdf.ts";
import type { ByteStream, StorageBackend, StoredObject } from "../types.ts";

/** Every implementation names its half-written files this way and skips them when listing. */
const TEMP_SUFFIX = ".tmp";

/** True when the path does not lead to anything, as opposed to leading to something that will not open. */
function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Rename over whatever is there, waiting out a file that is briefly in use.
 *
 * Windows refuses to replace a file that someone has open, and in a synced folder someone usually does for a
 * moment: the sync client or a virus scanner looking at what was just written.
 */
async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const inUse = ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");
      if (!inUse || attempt === 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 10));
    }
  }
}

export class LocalFsBackend implements StorageBackend {
  readonly kind = "local";
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  /**
   * Map a vault path onto a filesystem path.
   *
   * Vault paths come from decrypted names, so they are attacker-influenced in the case of a hostile
   * vault. Resolve and confine to the root: a `..` that escapes must fail loudly, not write outside
   * the vault directory.
   */
  private resolvePath(path: string): string {
    const normalised = posix.normalize(path).replace(/^\/+/, "");
    const full = resolve(this.root, normalised.split("/").join(sep));
    // The root of a drive already ends in a separator. Adding a second one made every path on a USB
    // stick look like an escape.
    const inside = this.root.endsWith(sep) ? this.root : this.root + sep;
    if (full !== this.root && !full.startsWith(inside)) {
      throw new ObscuraError(`path escapes the vault root: ${path}`);
    }
    return full;
  }

  /**
   * Fail when the vault folder itself is gone.
   *
   * An unplugged drive must not look like an empty vault, and writing must not bring the folder back:
   * the result would be a second, empty vault folder beside the real one.
   */
  private async requireRoot(): Promise<void> {
    const info = await stat(this.root).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!info?.isDirectory()) {
      throw new StorageUnavailableError(`the vault folder is not there: ${this.root}`);
    }
  }

  async put(path: string, data: Uint8Array): Promise<void> {
    await this.replace(path, (file) => file.writeFile(data));
  }

  async putStream(path: string, size: number, source: ByteStream): Promise<void> {
    await this.replace(path, async (file) => {
      let written = 0;
      for await (const part of source) {
        await file.writeFile(part); // carries on where the last one stopped
        written += part.length;
      }
      if (written !== size) throw new ObscuraError(`${path}: ${written} bytes instead of the ${size} announced`);
    });
  }

  private async replace(path: string, write: (file: FileHandle) => Promise<void>): Promise<void> {
    const target = this.resolvePath(path);
    await this.requireRoot();
    await mkdir(dirname(target), { recursive: true });
    // Write beside the target, flush, then rename. A crash leaves the old object or the new one, and the
    // flush is what makes that true for a power cut: without it the rename can reach the disk before the
    // bytes do. The name is short because the stored name may already use the 255 a filesystem allows.
    const temp = join(dirname(target), `.tmp-${toB64u(randomBytes(9))}${TEMP_SUFFIX}`);
    try {
      const handle = await open(temp, "wx");
      try {
        await write(handle);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await replaceFile(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async get(path: string, range?: { start: number; end: number }): Promise<Uint8Array> {
    const target = this.resolvePath(path);
    try {
      if (!range) return new Uint8Array(await readFile(target));
      const handle = await open(target, "r");
      try {
        const buffer = new Uint8Array(Math.max(0, range.end - range.start + 1));
        let filled = 0;
        while (filled < buffer.length) {
          const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, range.start + filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        return buffer.subarray(0, filled);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
      await this.requireRoot();
      throw new NotFoundError(`no such object: ${path}`);
    }
  }

  async list(prefix: string): Promise<string[]> {
    const out: string[] = [];
    await this.walk(prefix, async (path) => void out.push(path));
    return out.sort();
  }

  async listObjects(prefix: string): Promise<StoredObject[]> {
    const out: StoredObject[] = [];
    await this.walk(prefix, async (path, file) => {
      try {
        const info = await stat(file);
        out.push({ path, size: info.size, modifiedAt: Math.round(info.mtimeMs) });
      } catch (error) {
        if (!isMissing(error)) throw error; // removed between the listing and this look at it
      }
    });
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  private async walk(prefix: string, visit: (path: string, file: string) => Promise<void>): Promise<void> {
    const base = prefix.split("/").filter(Boolean);
    const step = async (dir: string, at: string[]): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (!isMissing(error)) throw error;
        await this.requireRoot();
        return;
      }
      for (const entry of entries) {
        const child = [...at, entry.name];
        if (entry.isDirectory()) await step(join(dir, entry.name), child);
        else if (!entry.name.endsWith(TEMP_SUFFIX)) await visit(child.join("/"), join(dir, entry.name));
      }
    };
    await step(this.resolvePath(base.join("/")), base);
  }

  async delete(path: string): Promise<void> {
    try {
      await unlink(this.resolvePath(path));
    } catch (error) {
      if (!isMissing(error)) throw error;
      await this.requireRoot();
    }
  }

  async stat(path: string): Promise<{ size: number } | null> {
    try {
      const info = await stat(this.resolvePath(path));
      return info.isFile() ? { size: info.size } : null;
    } catch (error) {
      // Only "not there" may answer null. A permission problem read as "absent" would let `create` replace
      // the vault it could not see.
      if (!isMissing(error)) throw error;
      await this.requireRoot();
      return null;
    }
  }

  async move(from: string, to: string): Promise<void> {
    // Both paths go through resolvePath, so a traversal attempt in either one is rejected before
    // anything touches the filesystem.
    const source = this.resolvePath(from);
    const target = this.resolvePath(to);
    await this.requireRoot();
    await mkdir(dirname(target), { recursive: true });
    try {
      await replaceFile(source, target);
    } catch (error) {
      if (isMissing(error)) throw new NotFoundError(`no such object: ${from}`);
      throw error;
    }
  }
}
