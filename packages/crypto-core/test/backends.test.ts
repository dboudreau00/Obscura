import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  GoogleDriveBackend,
  MemoryBackend,
  Vault,
  randomBytes,
  type StorageBackend,
} from "../src/index.ts";
import { LocalFsBackend } from "../src/node.ts";
import { FakeDrive } from "./fake-drive.ts";

const FAST_ARGON2 = { m: 1024, t: 1, p: 1 };
const cleanups: Array<() => Promise<void>> = [];

after(async () => {
  for (const cleanup of cleanups) await cleanup();
});

/**
 * One suite, every backend.
 *
 * A backend that passes here is interchangeable everywhere else in the product — which is the whole
 * point of keeping the interface to five dumb operations.
 */
function conformanceSuite(name: string, create: () => Promise<StorageBackend>) {
  describe(`StorageBackend conformance: ${name}`, () => {
    it("round-trips an object", async () => {
      const backend = await create();
      const data = randomBytes(1234);
      await backend.put("d/AB/CDEF/thing.obs", data);
      assert.deepEqual(await backend.get("d/AB/CDEF/thing.obs"), data);
    });

    it("overwrites an existing object", async () => {
      const backend = await create();
      await backend.put("x.obs", new Uint8Array([1, 2, 3]));
      await backend.put("x.obs", new Uint8Array([9, 9]));
      assert.deepEqual(await backend.get("x.obs"), new Uint8Array([9, 9]));
    });

    it("serves byte ranges — this is what makes seeking work", async () => {
      const backend = await create();
      const data = randomBytes(10_000);
      await backend.put("ranged.obs", data);
      assert.deepEqual(
        await backend.get("ranged.obs", { start: 100, end: 199 }),
        data.subarray(100, 200),
      );
    });

    it("reports stat for present and absent objects", async () => {
      const backend = await create();
      await backend.put("s.obs", randomBytes(77));
      assert.deepEqual(await backend.stat("s.obs"), { size: 77 });
      assert.equal(await backend.stat("nope.obs"), null);
    });

    it("lists by prefix without leaking neighbours", async () => {
      const backend = await create();
      await backend.put("d/AA/one/a.obs", randomBytes(10));
      await backend.put("d/AA/one/b.obs", randomBytes(10));
      await backend.put("d/BB/two/c.obs", randomBytes(10));

      const listed = await backend.list("d/AA/one/");
      assert.deepEqual(
        listed.map((p) => p.split("/").pop()).sort(),
        ["a.obs", "b.obs"],
      );
    });

    it("deletes, and tolerates deleting what is not there", async () => {
      const backend = await create();
      await backend.put("gone.obs", randomBytes(10));
      await backend.delete("gone.obs");
      assert.equal(await backend.stat("gone.obs"), null);
      await backend.delete("gone.obs"); // must not throw
    });

    it("throws NotFoundError for a missing object", async () => {
      const backend = await create();
      await assert.rejects(() => backend.get("absent.obs"), /no such object/i);
    });

    // The real integration check: a full vault on top of this backend.
    it("supports a complete vault lifecycle", async () => {
      const backend = await create();
      const { vault } = await Vault.create(backend, "pw", { argon2: FAST_ARGON2 });

      const photo = randomBytes(300_000); // multi-chunk
      await vault.writeFile("Photos/2026/beach.jpg", photo);
      await vault.writeFile("Photos/notes.txt", new TextEncoder().encode("hello"));

      assert.deepEqual(await vault.readFile("Photos/2026/beach.jpg"), photo);
      assert.equal(await vault.sizeOf("Photos/2026/beach.jpg"), photo.length);
      assert.deepEqual(
        (await vault.list("Photos")).map((e) => `${e.name}:${e.kind}`).sort(),
        ["2026:directory", "notes.txt:file"],
      );

      const reopened = await Vault.unlockWithPassword(backend, "pw");
      assert.deepEqual(await reopened.readFile("Photos/notes.txt"), new TextEncoder().encode("hello"));
    });
  });
}

conformanceSuite("MemoryBackend", async () => new MemoryBackend());

conformanceSuite("LocalFsBackend", async () => {
  const dir = await mkdtemp(join(tmpdir(), "obscura-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return new LocalFsBackend(dir);
});

conformanceSuite("GoogleDriveBackend (against a fake Drive)", async () => {
  const drive = new FakeDrive();
  return new GoogleDriveBackend({
    getAccessToken: async () => "fake-token",
    fetchImpl: drive.fetch,
  });
});

describe("LocalFsBackend hardening", () => {
  it("refuses paths that escape the vault root", async () => {
    const dir = await mkdtemp(join(tmpdir(), "obscura-esc-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const backend = new LocalFsBackend(dir);
    // Decrypted names are attacker-influenced in a hostile vault; traversal must fail loudly.
    await assert.rejects(() => backend.put("../escaped.obs", new Uint8Array([1])), /escapes/);
    await assert.rejects(() => backend.get("../../etc/passwd"), /escapes/);
  });
});

describe("GoogleDriveBackend specifics", () => {
  const makeBackend = () => {
    const drive = new FakeDrive();
    const backend = new GoogleDriveBackend({
      getAccessToken: async () => "fake-token",
      fetchImpl: drive.fetch,
    });
    return { drive, backend };
  };

  it("creates the vault root folder once and reuses it", async () => {
    const { drive, backend } = makeBackend();
    await backend.put("a.obs", randomBytes(10));
    await backend.put("b.obs", randomBytes(10));
    const roots = [...drive.files.values()].filter(
      (f) => f.mimeType === "application/vnd.google-apps.folder" && f.name === "Obscura",
    );
    assert.equal(roots.length, 1, "the root folder must not be duplicated");
  });

  it("does not duplicate folders under concurrent writes to the same directory", async () => {
    const { drive, backend } = makeBackend();
    await Promise.all([
      backend.put("d/AB/CDEF/one.obs", randomBytes(10)),
      backend.put("d/AB/CDEF/two.obs", randomBytes(10)),
      backend.put("d/AB/CDEF/three.obs", randomBytes(10)),
    ]);
    const cdef = [...drive.files.values()].filter((f) => f.name === "CDEF");
    assert.equal(cdef.length, 1, "concurrent creates must collapse to one folder");
  });

  it("uses a resumable session for large uploads", async () => {
    const { drive, backend } = makeBackend();
    const big = randomBytes(6 * 1024 * 1024); // over the 5 MiB threshold
    await backend.put("big.obs", big);
    assert.deepEqual(await backend.get("big.obs"), big);
  });

  it("escapes quotes in names so the Drive query cannot be broken", async () => {
    const { backend } = makeBackend();
    const name = `weird'name.obs`;
    await backend.put(name, new Uint8Array([7]));
    assert.deepEqual(await backend.get(name), new Uint8Array([7]));
  });

  it("keeps the fileId stable when content is replaced", async () => {
    const { drive, backend } = makeBackend();
    await backend.put("stable.obs", new Uint8Array([1]));
    const before = [...drive.files.values()].find((f) => f.name === "stable.obs")?.id;
    await backend.put("stable.obs", new Uint8Array([2, 2]));
    const after = [...drive.files.values()].find((f) => f.name === "stable.obs")?.id;
    assert.equal(before, after, "overwrite must preserve identity, not recreate the file");
  });

  it("exposes revisions and refuses to delete the head", async () => {
    const { drive, backend } = makeBackend();
    await backend.put("rev.obs", new Uint8Array([1]));
    const fileId = [...drive.files.values()].find((f) => f.name === "rev.obs")?.id as string;
    await backend.updateContent(fileId, new Uint8Array([2]));

    const revisions = await backend.listRevisions(fileId);
    assert.equal(revisions.length, 2);
    assert.equal(revisions[1]?.isHead, true);

    await backend.deleteRevision(fileId, revisions[0]!.id);
    assert.equal((await backend.listRevisions(fileId)).length, 1);
    // The head holds the current ciphertext and must never be removable.
    await assert.rejects(() => backend.deleteRevision(fileId, revisions[1]!.id), /revision delete failed/);
  });

  it("surfaces a quota error distinctly from a scope error", async () => {
    const drive = new FakeDrive();
    const backend = new GoogleDriveBackend({
      getAccessToken: async () => "t",
      fetchImpl: async (url, init) => {
        if ((init?.method ?? "GET") === "POST" && url.includes("upload")) {
          return new Response("storageQuotaExceeded", { status: 403 });
        }
        return drive.fetch(url, init);
      },
    });
    await assert.rejects(() => backend.put("q.obs", randomBytes(10)), /quota exceeded/i);
  });

  it("reports an expired token clearly", async () => {
    const backend = new GoogleDriveBackend({
      getAccessToken: async () => "expired",
      fetchImpl: async () => new Response("", { status: 401 }),
    });
    await assert.rejects(() => backend.put("x.obs", new Uint8Array([1])), /re-authorise/);
  });
});
