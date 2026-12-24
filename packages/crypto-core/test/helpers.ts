/** Small things most suites need. */

import { MemoryBackend, decryptContent, type StoredObject } from "../src/index.ts";

/** Cheap Argon2 parameters — the tests exercise correctness, not cost. */
export const FAST_ARGON2 = { m: 1024, t: 1, p: 1 };

export const text = (s: string): Uint8Array => new TextEncoder().encode(s);
export const read = (b: Uint8Array): string => new TextDecoder().decode(b);

export type StorageOp = "put" | "get" | "stat" | "list" | "delete" | "move";

/**
 * Memory storage with latency and a hook before each operation.
 *
 * Latency is the point: with storage that answers at once, two operations never overlap and a lock never
 * lands in the middle of one, so most of what goes wrong in practice cannot happen in a test. The hook can
 * throw to stand in for storage that fails.
 */
export class SlowBackend extends MemoryBackend {
  hook: ((op: StorageOp, path: string) => void | Promise<void>) | null = null;
  ops = 0;

  private async before(op: StorageOp, path: string): Promise<void> {
    this.ops++;
    await this.hook?.(op, path);
    await new Promise((resolve) => setImmediate(resolve));
  }
  override async put(path: string, data: Uint8Array): Promise<void> {
    await this.before("put", path);
    return super.put(path, data);
  }
  override async get(path: string, range?: { start: number; end: number }): Promise<Uint8Array> {
    await this.before("get", path);
    return super.get(path, range);
  }
  override async stat(path: string): Promise<{ size: number } | null> {
    await this.before("stat", path);
    return super.stat(path);
  }
  override async listObjects(prefix: string): Promise<StoredObject[]> {
    await this.before("list", prefix);
    return super.listObjects(prefix);
  }
  override async delete(path: string): Promise<void> {
    await this.before("delete", path);
    return super.delete(path);
  }
  override async move(from: string, to: string): Promise<void> {
    await this.before("move", from);
    return super.move(from, to);
  }
}

/** What a storage provider can read of a vault with a key of 32 zero bytes. Anything at all is a disaster. */
export function readableWithZeroKey(backend: MemoryBackend, vaultId: string): string[] {
  const out: string[] = [];
  for (const [path, data] of backend.objects) {
    if (!path.startsWith("d/")) continue;
    try {
      out.push(read(decryptContent(new Uint8Array(32), vaultId, data)));
    } catch {
      // Sealed under a real key, as it should be.
    }
  }
  return out;
}
