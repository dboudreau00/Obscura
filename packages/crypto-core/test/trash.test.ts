/**
 * The trash, spec §7.6: one record per item, so that nothing in it can be forgotten.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  NotFoundError,
  TRASH_DIR,
  Vault,
  emptyTrash,
  fsck,
  listTrash,
  moveToTrash,
  purgeFromTrash,
  restoreFromTrash,
  trashFolder,
} from "../src/index.ts";
import { FAST_ARGON2, SlowBackend, read, text } from "./helpers.ts";

async function setup(...files: string[]) {
  const backend = new SlowBackend();
  const { vault } = await Vault.create(backend, "pw", { argon2: FAST_ARGON2 });
  for (const path of files) await vault.writeFile(path, text(`content of ${path}`));
  return { backend, vault };
}

const paths = async (vault: Vault) => (await listTrash(vault)).map((entry) => entry.originalPath);
const names = async (vault: Vault, path = "") => (await vault.list(path)).map((entry) => entry.name);

describe("the trash record", () => {
  it("is exactly what the other two implementations write", async () => {
    const { vault } = await setup("Photos/a.jpg");
    const entry = await moveToTrash(vault, "Photos/a.jpg");
    assert.match(entry.id, /^trs_[\w-]{16}$/);
    const record = JSON.parse(read(await vault.readFile(`${TRASH_DIR}/${entry.id}.json`))) as Record<string, unknown>;
    assert.deepEqual(record, {
      version: 1,
      id: entry.id,
      originalPath: "Photos/a.jpg",
      size: text("content of Photos/a.jpg").length,
      deletedAt: entry.deletedAt,
    });
    assert.match(entry.deletedAt as string, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.deepEqual((await names(vault, TRASH_DIR)).sort(), [entry.id, `${entry.id}.json`].sort());
  });

  it("does not outlive the item, restored or purged", async () => {
    const { vault } = await setup("a.txt", "b.txt");
    const [a, b] = [await moveToTrash(vault, "a.txt"), await moveToTrash(vault, "b.txt")];
    await restoreFromTrash(vault, a.id);
    await purgeFromTrash(vault, b.id);
    assert.deepEqual(await names(vault, TRASH_DIR), []);
  });
});

describe("deleting", () => {
  it("remembers every file when several are deleted at once", async () => {
    const files = Array.from({ length: 8 }, (_, i) => `${i}.jpg`);
    const { vault } = await setup(...files);
    await Promise.all(files.map((file) => moveToTrash(vault, file)));
    assert.deepEqual((await paths(vault)).sort(), files);
    assert.deepEqual(await names(vault), [".obscura"]);
  });

  it("leaves the file alone when it is cut off half way", async () => {
    const { backend, vault } = await setup("a.txt");
    backend.hook = (op) => {
      if (op === "move") throw new Error("connection lost");
    };
    await assert.rejects(() => moveToTrash(vault, "a.txt"), /connection lost/);
    backend.hook = null;
    assert.equal(read(await vault.readFile("a.txt")), "content of a.txt");
    assert.deepEqual(await listTrash(vault), []);
    assert.deepEqual(await names(vault, TRASH_DIR), []);
  });

  it("keeps the name of a file that did move although the answer got lost", async () => {
    const { backend, vault } = await setup("a.txt");
    const move = backend.move.bind(backend);
    backend.move = async (from, to) => {
      await move(from, to);
      throw new Error("no answer");
    };
    await assert.rejects(() => moveToTrash(vault, "a.txt"), /no answer/);
    assert.deepEqual(await paths(vault), ["a.txt"]);
  });

  it("works on a file too damaged to say how large it is", async () => {
    const { backend, vault } = await setup("a.txt");
    const object = [...backend.objects.keys()].find((path) => path.endsWith(".obs")) as string;
    await backend.put(object, text("not a vault object"));
    assert.equal((await moveToTrash(vault, "a.txt")).size, 0);
    assert.deepEqual(await paths(vault), ["a.txt"]);
  });

  it("says so when there is nothing to delete", async () => {
    const { vault } = await setup();
    await assert.rejects(() => moveToTrash(vault, "missing.txt"), NotFoundError);
    assert.deepEqual(await listTrash(vault), []);
  });
});

describe("listing", () => {
  it("is an error when the storage does not answer, never an empty trash", async () => {
    const { backend, vault } = await setup("a.txt", "b.txt");
    await moveToTrash(vault, "a.txt");
    await moveToTrash(vault, "b.txt");
    const total = async () => {
      backend.ops = 0;
      assert.equal((await listTrash(vault)).length, 2);
      return backend.ops;
    };
    for (let at = await total(); at >= 1; at--) {
      backend.ops = 0;
      backend.hook = () => {
        if (backend.ops === at) throw new Error("503");
      };
      await assert.rejects(() => listTrash(vault), /503/, `operation ${at}`);
      backend.hook = null;
      await new Promise((resolve) => setTimeout(resolve, 20)); // reads that were already on their way
    }
    assert.equal(await total() > 0, true);
  });

  it("shows the newest first, then goes by id", async () => {
    const { vault } = await setup("a", "b", "c", "d");
    for (const [id, deletedAt] of [
      ["trs_bbbbbbbbbbbbbbbb", "2026-12-01T00:00:00.000Z"],
      ["trs_aaaaaaaaaaaaaaaa", "2026-12-01T00:00:00.000Z"],
      ["trs_cccccccccccccccc", "2026-12-02T00:00:00Z"],
    ] as const) {
      await vault.writeFile(`${TRASH_DIR}/${id}`, text(id));
      await vault.writeFile(
        `${TRASH_DIR}/${id}.json`,
        text(JSON.stringify({ version: 1, id, originalPath: id, size: 1, deletedAt })),
      );
    }
    assert.deepEqual(await paths(vault), ["trs_cccccccccccccccc", "trs_aaaaaaaaaaaaaaaa", "trs_bbbbbbbbbbbbbbbb"]);
  });

  it("merges the shared index of earlier versions, and does not touch it", async () => {
    const { vault } = await setup();
    const old = { version: 1, entries: [
      { id: "trs_old1", originalPath: "Photos/old.jpg", size: 3, deletedAt: "2026-08-01T10:00:00.000Z" },
      { id: "trs_gone", originalPath: "gone.jpg", size: 3, deletedAt: "2026-08-01T10:00:00.000Z" },
      { id: "trs_both", originalPath: "from the index.txt", size: 3, deletedAt: "2026-08-01T10:00:00.000Z" },
      { broken: true }, null,
    ] };
    await vault.writeFile(`${TRASH_DIR}/index.json`, text(JSON.stringify(old)));
    await vault.writeFile(`${TRASH_DIR}/trs_old1`, text("old"));
    await vault.writeFile(`${TRASH_DIR}/trs_both`, text("two"));
    await vault.writeFile(
      `${TRASH_DIR}/trs_both.json`,
      text(JSON.stringify({ version: 1, id: "trs_both", originalPath: "from the record.txt", size: 3, deletedAt: "2026-12-01T10:00:00.000Z" })),
    );
    assert.deepEqual(await paths(vault), ["from the record.txt", "Photos/old.jpg"]);
    assert.equal(await restoreFromTrash(vault, "trs_old1"), "Photos/old.jpg");
    assert.deepEqual(await paths(vault), ["from the record.txt"]);
    assert.deepEqual(JSON.parse(read(await vault.readFile(`${TRASH_DIR}/index.json`))), old);
  });

  it("still lists a file whose record is lost or damaged, and restores it", async () => {
    const { vault } = await setup();
    await vault.writeFile(`${TRASH_DIR}/trs_norecord`, text("one"));
    await vault.writeFile(`${TRASH_DIR}/trs_damaged`, text("two!"));
    await vault.writeFile(`${TRASH_DIR}/trs_damaged.json`, text("{ half"));
    await vault.writeFile(`${TRASH_DIR}/trs_nofile.json`, text(JSON.stringify({ originalPath: "x", size: 1 })));
    assert.deepEqual(await listTrash(vault), [
      { id: "trs_damaged", originalPath: null, size: 4, deletedAt: null },
      { id: "trs_norecord", originalPath: null, size: 3, deletedAt: null },
    ]);
    assert.equal(await restoreFromTrash(vault, "trs_norecord"), "Recovered/trs_norecord");
    assert.equal(read(await vault.readFile("Recovered/trs_norecord")), "one");
  });
});

describe("restoring", () => {
  it("keeps every version of a file that was deleted more than once", async () => {
    const { vault } = await setup();
    const trashed = [];
    for (const version of ["v1", "v2"]) {
      await vault.writeFile("docs/a.txt", text(version));
      trashed.push(await moveToTrash(vault, "docs/a.txt"));
    }
    await vault.writeFile("docs/a.txt", text("v3"));
    const restored = [];
    for (const { id } of trashed) restored.push(await restoreFromTrash(vault, id));
    assert.deepEqual(restored, ["docs/a (2).txt", "docs/a (3).txt"]);
    const contents = [];
    for (const name of await names(vault, "docs")) contents.push(read(await vault.readFile(`docs/${name}`)));
    assert.deepEqual(contents.sort(), ["v1", "v2", "v3"]);
    assert.deepEqual(await listTrash(vault), []);
  });

  it("brings back the folder the file was in", async () => {
    const { vault } = await setup("2019/Iceland/a.jpg");
    const { entries } = await trashFolder(vault, "2019");
    assert.deepEqual(await names(vault), [".obscura"]);
    assert.equal(await restoreFromTrash(vault, entries[0]!.id), "2019/Iceland/a.jpg");
  });

  it("does not trust the path in a record", async () => {
    const { vault } = await setup();
    await vault.writeFile(`${TRASH_DIR}/trs_odd`, text("x"));
    await vault.writeFile(`${TRASH_DIR}/trs_odd.json`, text(JSON.stringify({ originalPath: "../../etc/passwd", size: 1 })));
    assert.equal(await restoreFromTrash(vault, "trs_odd"), "Recovered/trs_odd");
    for (const id of ["../index", "trs_unknown", "", "a/b"]) {
      await assert.rejects(() => restoreFromTrash(vault, id), NotFoundError, id);
      await assert.rejects(() => purgeFromTrash(vault, id), NotFoundError, id);
    }
  });
});

describe("emptying", () => {
  it("keeps what could not be deleted, and says how much that is", async () => {
    const { backend, vault } = await setup("a.txt", "b.txt");
    const a = await moveToTrash(vault, "a.txt");
    await moveToTrash(vault, "b.txt");
    const stuck = [...backend.objects.keys()];
    const listing = await vault.list(TRASH_DIR);
    const storedName = listing.find((entry) => entry.name === a.id)!.storedName;
    const object = stuck.find((path) => path.endsWith(storedName));
    backend.hook = (op, path) => {
      if (op === "delete" && path === object) throw new Error("500");
    };
    const result = await emptyTrash(vault);
    backend.hook = null;
    assert.equal(result.purged, 1);
    assert.equal(result.failed, 1);
    assert.deepEqual(await paths(vault), ["a.txt"]);
    assert.equal(await restoreFromTrash(vault, a.id), "a.txt");
  });
});

describe("deleting a folder", () => {
  it("puts every file in the trash and removes the folder", async () => {
    const { vault } = await setup("Trip/1.jpg", "Trip/day/2.jpg", "Trip/day/night/3.jpg", "keep.txt");
    await vault.mkdirp("Trip/empty");
    const { entries, keptFolders } = await trashFolder(vault, "Trip");
    assert.deepEqual(entries.map((entry) => entry.originalPath).sort(), ["Trip/1.jpg", "Trip/day/2.jpg", "Trip/day/night/3.jpg"]);
    assert.deepEqual(keptFolders, []);
    assert.deepEqual(await names(vault), [".obscura", "keep.txt"]);
    assert.equal((await fsck(vault)).healthy, true);
  });

  it("keeps a folder that holds something it cannot read", async () => {
    const { backend, vault } = await setup("Trip/1.jpg", "Trip/day/2.jpg");
    const [entry] = await vault.list("Trip/day");
    const original = [...backend.objects.keys()].find((path) => path.endsWith(entry!.storedName)) as string;
    await backend.put(original.replace(/\.obs$/, " (1).obs"), await backend.get(original));
    const { entries, keptFolders } = await trashFolder(vault, "Trip");
    assert.equal(entries.length, 2);
    assert.deepEqual(keptFolders, ["Trip/day", "Trip"]);
    assert.equal((await vault.listDetailed("Trip/day")).unreadable.length, 1);
  });

  it("stops at the first failure with everything still reachable", async () => {
    const { backend, vault } = await setup("Trip/1.jpg", "Trip/2.jpg", "Trip/3.jpg");
    let moves = 0;
    backend.hook = (op) => {
      if (op === "move" && ++moves === 2) throw new Error("503");
    };
    await assert.rejects(() => trashFolder(vault, "Trip"), /503/);
    backend.hook = null;
    assert.deepEqual([...(await names(vault, "Trip")), ...(await paths(vault)).map((p) => p!.split("/")[1])].sort(), ["1.jpg", "2.jpg", "3.jpg"]);
  });

  it("takes along a file that another device adds meanwhile", async () => {
    const { backend, vault } = await setup("Trip/1.jpg");
    let added = false;
    backend.hook = async (op) => {
      if (op !== "move" || added) return;
      added = true;
      await vault.writeFile("Trip/late.jpg", text("late"));
    };
    const { entries } = await trashFolder(vault, "Trip");
    assert.deepEqual(entries.map((entry) => entry.originalPath).sort(), ["Trip/1.jpg", "Trip/late.jpg"]);
    assert.deepEqual(await names(vault), [".obscura"]);
  });
});
