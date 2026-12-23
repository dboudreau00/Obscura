/**
 * Storage backends.
 *
 * The interface is deliberately five dumb operations. Anything that can do them can back a bucket,
 * which is what keeps Obscura from being hostage to one vendor's API policy — the Google Photos
 * research (docs/RESEARCH.md §5) is precisely why that matters.
 */

import { NotFoundError } from "./errors.ts";
import type { StorageBackend, StoredObject } from "./types.ts";

/** In-memory backend. Used by the test suite and by the web console's trial mode. */
export class MemoryBackend implements StorageBackend {
  readonly kind = "memory";
  readonly objects = new Map<string, Uint8Array>();
  readonly #changed = new Map<string, number>();

  async put(path: string, data: Uint8Array): Promise<void> {
    this.objects.set(path, data.slice());
    this.#changed.set(path, Date.now());
  }

  async get(path: string, range?: { start: number; end: number }): Promise<Uint8Array> {
    const object = this.objects.get(path);
    if (!object) throw new NotFoundError(`no such object: ${path}`);
    if (!range) return object.slice();
    return object.slice(range.start, range.end + 1);
  }

  async list(prefix: string): Promise<string[]> {
    return (await this.listObjects(prefix)).map((object) => object.path);
  }

  async listObjects(prefix: string): Promise<StoredObject[]> {
    const out: StoredObject[] = [];
    for (const [path, data] of this.objects) {
      if (path.startsWith(prefix)) out.push({ path, size: data.length, modifiedAt: this.#changed.get(path) });
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async delete(path: string): Promise<void> {
    this.objects.delete(path);
    this.#changed.delete(path);
  }

  async stat(path: string): Promise<{ size: number } | null> {
    const object = this.objects.get(path);
    return object ? { size: object.length } : null;
  }

  async move(from: string, to: string): Promise<void> {
    const object = this.objects.get(from);
    if (!object) throw new NotFoundError(`no such object: ${from}`);
    await this.put(to, object);
    await this.delete(from);
  }
}

/**
 * Relocate an object, using the backend's native move when it has one.
 *
 * The fallback order matters: copy, verify the copy landed, *then* delete. Deleting first — or
 * trusting the write without checking — turns a transient failure into permanent data loss, and
 * this runs on flaky mobile connections by design.
 */
export async function moveObject(
  backend: StorageBackend,
  from: string,
  to: string,
): Promise<void> {
  if (backend.move) {
    await backend.move(from, to);
    return;
  }
  const data = await backend.get(from);
  await backend.put(to, data);
  const landed = await backend.stat(to);
  if (!landed || landed.size !== data.length) {
    throw new NotFoundError(
      `move of ${from} did not land at ${to}; the original has been left in place`,
    );
  }
  await backend.delete(from);
}
