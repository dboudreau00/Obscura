import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { after, describe, it, mock } from "node:test";

import {
  GoogleDriveBackend,
  MemoryBackend,
  NotFoundError,
  SignInRequiredError,
  StorageFullError,
  StorageUnavailableError,
  Vault,
  maxNameBytes,
  randomBytes,
  type StorageBackend,
} from "../src/index.ts";
import { LocalFsBackend } from "../src/node.ts";
import { FakeDrive, googleError } from "./fake-drive.ts";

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

    it("gives what there is of a range that runs past the end, down to nothing", async () => {
      const backend = await create();
      const data = randomBytes(100);
      await backend.put("short.obs", data);
      assert.deepEqual(await backend.get("short.obs", { start: 90, end: 500 }), data.subarray(90));
      assert.equal((await backend.get("short.obs", { start: 100, end: 500 })).length, 0);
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

    it("lists the whole store from the top, at any depth", async () => {
      // One folder deep was enough for browsing, so a backend that stopped there looked fine, and the
      // integrity check that starts from here called a vault with lost files healthy.
      const backend = await create();
      const paths = ["d/AA/one/a.obs", "d/AA/one/b.obs", "d/BB/two/c.obs", "vault.obscura.json"];
      for (const path of paths) await backend.put(path, randomBytes(10));
      assert.deepEqual((await backend.list("")).sort(), paths);
      assert.deepEqual((await backend.list("d/")).sort(), paths.slice(0, 3));
      assert.deepEqual(await backend.list("d/ZZ/none/"), []);
    });

    it("lists sizes that match what is stored, where it lists them at all", async () => {
      const backend = await create();
      if (!backend.listObjects) return;
      await backend.put("d/AA/one/a.obs", randomBytes(10));
      await backend.put("d/AA/one/b.obs", randomBytes(2000));
      const listed = await backend.listObjects("d/AA/one/");
      assert.deepEqual(
        listed.map(({ path, size }) => ({ path, size })).sort((a, b) => (a.path < b.path ? -1 : 1)),
        [{ path: "d/AA/one/a.obs", size: 10 }, { path: "d/AA/one/b.obs", size: 2000 }],
      );
      for (const { modifiedAt } of listed) assert.ok(Math.abs(Date.now() - (modifiedAt as number)) < 60_000);
    });

    it("stores a stream whole or not at all, where it takes streams", async () => {
      const backend = await create();
      if (!backend.putStream) return;
      const data = randomBytes(700_000);
      const parts = function* (upTo = data.length) {
        for (let at = 0; at < upTo; at += 100_000) yield data.subarray(at, Math.min(at + 100_000, upTo));
      };
      await backend.putStream("d/AA/one/s.obs", data.length, parts());
      assert.deepEqual(await backend.get("d/AA/one/s.obs"), data);

      const broken = async function* () {
        yield* parts(300_000);
        throw new Error("source failed");
      };
      const late = async function* () {
        yield* parts();
        throw new Error("failed after the last byte");
      };
      for (const [path, source, error] of [
        ["d/AA/one/new.obs", broken(), /source failed/],
        ["d/AA/one/new.obs", late(), /after the last byte/],
        ["d/AA/one/s.obs", late(), /after the last byte/],
        ["d/AA/one/s.obs", broken(), /source failed/],
        ["d/AA/one/new.obs", parts(300_000), /bytes/],
      ] as const) {
        await assert.rejects(() => backend.putStream!(path, data.length, source), error);
      }
      assert.deepEqual(await backend.list(""), ["d/AA/one/s.obs"]);
      assert.deepEqual(await backend.get("d/AA/one/s.obs"), data, "the old object is untouched");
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

  async function folder() {
    const dir = await mkdtemp(join(tmpdir(), "obscura-fs-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return { dir, backend: new LocalFsBackend(dir) };
  }

  it("works at the root of a drive", async () => {
    // Only looks. A USB stick is the usual case, and every path on it used to count as an escape.
    const root = new LocalFsBackend(parse(process.cwd()).root);
    assert.equal(await root.stat("obscura-test-no-such-object.obs"), null);
    await assert.rejects(() => root.get("obscura-test-no-such-object.obs"), NotFoundError);
  });

  it("says that the folder is gone, and does not bring it back", async () => {
    const { dir, backend } = await folder();
    const { vault } = await Vault.create(backend, "pw", { argon2: FAST_ARGON2 });
    await vault.writeFile("a.txt", randomBytes(5));
    await rm(dir, { recursive: true });
    for (const [name, call] of [
      ["put", () => backend.put("d/AA/x.obs", randomBytes(1))],
      ["get", () => backend.get("vault.obscura.json")],
      ["stat", () => backend.stat("vault.obscura.json")],
      ["list", () => backend.list("")],
      ["delete", () => backend.delete("d/AA/x.obs")],
      ["move", () => backend.move("a", "b")],
      ["inspect", () => Vault.inspect(backend)],
      ["create", () => Vault.create(backend, "pw", { argon2: FAST_ARGON2 })],
      ["vault list", () => vault.list("")],
      ["vault write", () => vault.writeFile("b.txt", randomBytes(5))],
    ] as Array<[string, () => Promise<unknown>]>) {
      await assert.rejects(call, StorageUnavailableError, name);
    }
    await assert.rejects(() => readdir(dir), { code: "ENOENT" });
  });

  it("does not answer 'absent' for something it could not look at", async () => {
    const { dir } = await folder();
    // A path with a NUL cannot be looked up at all, which stands in for any failure that is not "missing".
    await assert.rejects(() => new LocalFsBackend(dir).stat("bad\0name.obs"), (error: unknown) => !(error instanceof NotFoundError));
  });

  it("flushes the bytes to disk before the rename makes them visible", async () => {
    const { dir, backend } = await folder();
    const probe = await open(join(dir, "probe"), "w");
    const handles = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
    await probe.close();
    const visibleAtSync: string[][] = [];
    const original = handles.sync;
    const spy = mock.method(handles, "sync", async function (this: unknown) {
      visibleAtSync.push((await readdir(dir)).filter((name) => name.endsWith(".obs")));
      return original.call(this);
    });
    try {
      await backend.put("a.obs", randomBytes(10));
    } finally {
      spy.mock.restore();
    }
    assert.deepEqual(visibleAtSync, [[]], "one flush, while the object was not there yet");
    assert.ok(await backend.stat("a.obs"));
  });

  it("stores the longest name the format allows", async () => {
    const { dir, backend } = await folder();
    const { vault } = await Vault.create(backend, "pw", { argon2: FAST_ARGON2 });
    const name = "n".repeat(maxNameBytes("file"));
    await vault.writeFile(name, randomBytes(5));
    assert.deepEqual((await vault.list("")).map((entry) => entry.name), [name]);
    assert.ok(dir);
  });

  it("does not list what an interrupted write left behind, in any implementation's spelling", async () => {
    const { dir, backend } = await folder();
    await mkdir(join(dir, "d", "AA"), { recursive: true });
    for (const name of [".tmp-abc.tmp", "xyz.obs.tmp"]) await writeFile(join(dir, "d", "AA", name), "half");
    await backend.put("d/AA/whole.obs", randomBytes(3));
    assert.deepEqual(await backend.list(""), ["d/AA/whole.obs"]);
    assert.deepEqual((await readdir(join(dir, "d", "AA"))).sort(), [".tmp-abc.tmp", "whole.obs", "xyz.obs.tmp"]);
  });

  it("leaves nothing behind when a write fails", async () => {
    const { dir, backend } = await folder();
    await mkdir(join(dir, "taken.obs")); // a folder in the way makes the final rename fail
    await writeFile(join(dir, "taken.obs", "inside"), "x");
    await assert.rejects(() => backend.put("taken.obs", randomBytes(3)));
    assert.deepEqual(await readdir(dir), ["taken.obs"]);
  });

  it("survives many writes to one object at the same moment", async () => {
    const { dir, backend } = await folder();
    await Promise.all(Array.from({ length: 40 }, (_, i) => backend.put("same.obs", new Uint8Array(1000).fill(i))));
    const stored = await backend.get("same.obs");
    assert.equal(stored.length, 1000);
    assert.ok(stored.every((byte) => byte === stored[0]), "bytes of two writes mixed");
    assert.deepEqual(await readdir(dir), ["same.obs"]);
  });

  it("opens a vault someone moved to another folder", async () => {
    const { dir, backend } = await folder();
    const { vault } = await Vault.create(backend, "pw", { argon2: FAST_ARGON2 });
    await vault.writeFile("Trip/a.txt", new TextEncoder().encode("a"));
    await rename(dir, `${dir}-moved`);
    cleanups.push(() => rm(`${dir}-moved`, { recursive: true, force: true }));
    const moved = await Vault.unlockWithPassword(new LocalFsBackend(`${dir}-moved`), "pw");
    assert.deepEqual((await moved.list("Trip")).map((entry) => entry.name), ["a.txt"]);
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
    const [head, old] = [revisions.find((r) => r.isHead), revisions.find((r) => !r.isHead)];
    assert.equal(head?.id, drive.files.get(fileId)?.revisions[1]?.id);

    await backend.deleteRevision(fileId, old!.id);
    assert.equal((await backend.listRevisions(fileId)).length, 1);
    // The head holds the current ciphertext and must never be removable.
    await assert.rejects(() => backend.deleteRevision(fileId, head!.id), /refused to delete an earlier version/);
    assert.equal((await backend.listRevisions(fileId)).length, 1);
  });

  it("surfaces a quota error distinctly from a scope error", async () => {
    const drive = new FakeDrive();
    const backend = new GoogleDriveBackend({
      getAccessToken: async () => "t",
      fetchImpl: async (url, init) => {
        if ((init?.method ?? "GET") === "POST" && url.includes("upload")) {
          return googleError(403, "storageQuotaExceeded");
        }
        return drive.fetch(url, init);
      },
    });
    await assert.rejects(
      () => backend.put("q.obs", randomBytes(10)),
      (error: unknown) => error instanceof StorageFullError && /full/.test(error.message),
    );
  });

  it("reports an expired token clearly", async () => {
    const backend = new GoogleDriveBackend({
      getAccessToken: async () => "expired",
      fetchImpl: async () => new Response("", { status: 401 }),
    });
    await assert.rejects(() => backend.put("x.obs", new Uint8Array([1])), SignInRequiredError);
  });
});
