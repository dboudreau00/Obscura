/**
 * Local filesystem backend.
 *
 * Useful in its own right (encrypt to an SD card or a NAS mount) and as the thing that makes the
 * rest of the product testable in CI without Google credentials.
 */

import { constants } from "node:fs";
import { access, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve, sep } from "node:path";

import { NotFoundError, ObscuraError } from "../errors.ts";
import type { StorageBackend } from "../types.ts";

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
    if (full !== this.root && !full.startsWith(this.root + sep)) {
      throw new ObscuraError(`path escapes the vault root: ${path}`);
    }
    return full;
  }

  async put(path: string, data: Uint8Array): Promise<void> {
    const target = this.resolvePath(path);
    await mkdir(dirname(target), { recursive: true });
    // Write to a temp file and rename: a crash mid-write must not leave a half-written object that
    // would fail authentication and look like tampering.
    const temp = `${target}.tmp-${Math.random().toString(36).slice(2)}`;
    await writeFile(temp, data);
    const { rename } = await import("node:fs/promises");
    await rename(temp, target);
  }

  async get(path: string, range?: { start: number; end: number }): Promise<Uint8Array> {
    const target = this.resolvePath(path);
    try {
      if (!range) return new Uint8Array(await readFile(target));
      const handle = await open(target, "r");
      try {
        const length = range.end - range.start + 1;
        const buffer = new Uint8Array(length);
        const { bytesRead } = await handle.read(buffer, 0, length, range.start);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new NotFoundError(`no such object: ${path}`);
      }
      throw error;
    }
  }

  async list(prefix: string): Promise<string[]> {
    const target = this.resolvePath(prefix);
    const out: string[] = [];
    const walk = async (dir: string, relative: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      for (const entry of entries) {
        const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(join(dir, entry.name), childRelative);
        else if (!entry.name.startsWith(".tmp-") && !entry.name.includes(".tmp-")) {
          out.push(prefix ? `${prefix.replace(/\/$/, "")}/${childRelative}` : childRelative);
        }
      }
    };
    await walk(target, "");
    return out.sort();
  }

  async delete(path: string): Promise<void> {
    await rm(this.resolvePath(path), { force: true });
  }

  async stat(path: string): Promise<{ size: number } | null> {
    try {
      const target = this.resolvePath(path);
      await access(target, constants.F_OK);
      return { size: (await stat(target)).size };
    } catch {
      return null;
    }
  }

  async move(from: string, to: string): Promise<void> {
    // Both paths go through resolvePath, so a traversal attempt in either one is rejected before
    // anything touches the filesystem.
    const source = this.resolvePath(from);
    const target = this.resolvePath(to);
    await mkdir(dirname(target), { recursive: true });
    await rename(source, target);
  }
}
