/**
 * Storage backends.
 *
 * The interface is deliberately five dumb operations. Anything that can do them can back a bucket,
 * which is what keeps Obscura from being hostage to one vendor's API policy — the Google Photos
 * research (docs/RESEARCH.md §5) is precisely why that matters.
 */

import { NotFoundError, ObscuraError } from "./errors.ts";
import type { ByteStream, StorageBackend, StoredObject } from "./types.ts";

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

/** Store an object from a source of known length. A backend that cannot stream gets it in one piece. */
export async function putStream(
  backend: StorageBackend,
  path: string,
  size: number,
  source: ByteStream,
): Promise<void> {
  if (backend.putStream) await backend.putStream(path, size, source);
  else await backend.put(path, await collect(size, source));
}

/** Store an object that must not exist yet. False when there is one, as far as the backend can tell. */
export async function createObject(
  backend: StorageBackend,
  path: string,
  size: number,
  source: ByteStream,
): Promise<boolean> {
  if (backend.create) return backend.create(path, size, source);
  await putStream(backend, path, size, source);
  return true;
}

/** Everything a source of known length has to give, in one piece. */
export async function collect(size: number, source: ByteStream): Promise<Uint8Array> {
  const whole = new Uint8Array(size);
  let at = 0;
  for await (const part of source) {
    if (at + part.length > size) throw new ObscuraError(`more than the ${size} bytes that were announced`);
    whole.set(part, at);
    at += part.length;
  }
  if (at !== size) throw new ObscuraError(`${at} bytes instead of the ${size} that were announced`);
  return whole;
}

/** How much of an object is copied at a time when a backend cannot move it by itself. */
const COPY_WINDOW = 4 * 1024 * 1024;

async function* readObject(backend: StorageBackend, path: string, size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < size; at += COPY_WINDOW) {
    yield await backend.get(path, { start: at, end: Math.min(at + COPY_WINDOW, size) - 1 });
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
  const source = await backend.stat(from);
  if (!source) throw new NotFoundError(`no such object: ${from}`);
  await putStream(backend, to, source.size, readObject(backend, from, source.size));
  const landed = await backend.stat(to);
  if (!landed || landed.size !== source.size) {
    throw new NotFoundError(
      `move of ${from} did not land at ${to}; the original has been left in place`,
    );
  }
  await backend.delete(from);
}
