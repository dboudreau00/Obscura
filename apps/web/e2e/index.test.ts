/** The index of a vault and what the pages make of it. Needs no browser. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LockedError,
  MemoryBackend,
  StorageUnavailableError,
  Vault,
  listTrash,
  moveToTrash,
  restoreFromTrash,
  trashFolder,
  type StorageBackend,
} from "@obscura/crypto-core";

import type { Found } from "../src/protocol.ts";
import { VaultIndex, type Folders } from "../src/vaultIndex.ts";
import { countFiles, documents, latestPhotos, monthOf, photosByMonth, search } from "../src/vaultViews.ts";

const CHEAP = { m: 1024, t: 1, p: 1 };
const bytes = (length = 3) => new Uint8Array(length).fill(1);

async function newVault(backend: StorageBackend = new MemoryBackend()): Promise<{ vault: Vault; backend: StorageBackend }> {
  return { vault: (await Vault.create(backend, "pw", { argon2: CHEAP })).vault, backend };
}

/** Fails when it does not come, instead of waiting for ever. */
const soon = (what: Promise<void>): Promise<void> =>
  Promise.race([what, new Promise<void>((_, fail) => setTimeout(() => fail(new Error("it did not come")), 5000).unref())]);

const paths = (folders: Folders): string[] => [...folders.values()].flatMap((entries) => entries.map(({ path }) => path)).sort();
const plain = (folders: Folders) => Object.fromEntries([...folders].sort(([a], [b]) => (a < b ? -1 : 1)));

describe("the index", () => {
  it("knows everything after any number of changes in this tab, as if it had read all of it again", async () => {
    // The same numbers every time, so that a failure can be looked at.
    let seed = 7;
    const dice = (sides: number) => (seed = (seed * 48271) % 2147483647) % sides;
    const { vault } = await newVault();
    const index = new VaultIndex(vault, () => {});
    const names = ["A", "B", "C", "D"];
    const folder = () => Array.from({ length: dice(4) }, () => names[dice(4)]).join("/");
    const inside = (name: string) => [folder(), name].filter(Boolean).join("/");
    const known = async (kind: Found["kind"]) => {
      const all = [...(await new VaultIndex(vault, () => {}).read()).values()].flat().filter((entry) => entry.kind === kind);
      return all[dice(Math.max(1, all.length))]?.path;
    };

    // What the worker does, with the paths that it tells the index about.
    const changes: Array<() => Promise<unknown>> = [
      async () => {
        const path = inside(`file ${dice(6)}.txt`);
        index.touch(path);
        await vault.writeFile(path, bytes(1 + dice(50)), "rename").finally(() => index.touch(path));
      },
      async () => {
        const path = inside(names[dice(4)] as string);
        await vault.mkdirp(path).finally(() => index.touch(path));
      },
      async () => {
        const [from, to] = [await known("file"), inside(`moved ${dice(4)}.txt`)];
        if (from) await vault.moveFile(from, to).finally(() => [from, to].forEach((path) => index.touch(path)));
      },
      async () => {
        const [from, to] = [await known("directory"), inside(names[dice(4)] as string)];
        if (from) await vault.moveFolder(from, to).finally(() => [from, to].forEach((path) => index.touch(path)));
      },
      async () => {
        const path = await known("file");
        if (path) await moveToTrash(vault, path).finally(() => index.touch(path));
      },
      async () => {
        const path = await known("directory");
        if (path && dice(3) === 0) await trashFolder(vault, path).finally(() => index.touch(path));
      },
      async () => {
        const [entry] = await listTrash(vault);
        if (entry) index.touch(await restoreFromTrash(vault, entry.id));
      },
    ];
    let done = 0;
    for (let round = 0; round < 400; round++) {
      await changes[dice(changes.length)]?.().then(
        () => done++,
        () => {}, // onto itself, into itself, onto one that is there: the vault says no, and nothing may be lost by that
      );
      if (dice(3) > 0) continue;
      assert.deepEqual(plain(await index.read()), plain(await new VaultIndex(vault, () => {}).read()), `after ${round + 1} changes`);
    }
    assert.ok(done > 250, `only ${done} changes went through`);
  });

  it("reads only the folder that was touched", async () => {
    const memory = new MemoryBackend();
    const { vault } = await newVault(memory);
    for (let i = 0; i < 20; i++) await vault.writeFile(`Folder ${i}/a.txt`, bytes());
    const index = new VaultIndex(vault, () => {});
    await index.read();
    const lists: string[] = [];
    const listObjects = memory.listObjects.bind(memory);
    memory.listObjects = (prefix) => (lists.push(prefix), listObjects(prefix));
    for (const path of ["Folder 3/b.txt", "b.txt"]) {
      await vault.writeFile(path, bytes());
      index.touch(path);
      assert.ok(paths(await index.read()).includes(path));
    }
    await index.read();
    assert.equal(lists.length, 2, "one folder for each change, and none when nothing was touched");
    assert.ok(!lists.includes("d/"), "that is the whole store");
  });

  it("answers at once with what it knows, and tells when another device has done something", async () => {
    const { vault, backend } = await newVault();
    await vault.writeFile("mine.txt", bytes());
    let now = 0;
    let told = 0;
    let onNews = () => {};
    const index = new VaultIndex(vault, () => (told++, onNews()), () => now);
    await index.read();
    const other = await Vault.unlockWithPassword(backend, "pw");
    await other.writeFile("theirs.txt", bytes());

    now = 59_000;
    assert.deepEqual(paths(await index.read()), ["mine.txt"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(told, 0, "not within a minute");

    now = 61_000;
    const news = new Promise<void>((resolve) => (onNews = resolve));
    assert.deepEqual(paths(await index.read()), ["mine.txt"]);
    await soon(news);
    assert.deepEqual(paths(await index.read()), ["mine.txt", "theirs.txt"]);
    now = 200_000;
    await index.read();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(told, 1, "nothing new, nothing to tell");
  });

  it("does not lose what this tab does while it reads everything again", async () => {
    const memory = new MemoryBackend();
    const { vault } = await newVault(memory);
    await vault.writeFile("a.txt", bytes());
    let now = 0;
    const index = new VaultIndex(vault, () => {}, () => now);
    await index.read();

    // The second reading gets its list, and before it is done with it a file is stored.
    let go = () => {};
    let listed = () => {};
    const waiting = new Promise<void>((resolve) => (listed = resolve));
    const listObjects = memory.listObjects.bind(memory);
    memory.listObjects = async (prefix) => {
      const found = await listObjects(prefix);
      if (prefix === "d/") {
        listed();
        await new Promise<void>((resolve) => (go = resolve));
      }
      return found;
    };
    now = 61_000;
    await index.read();
    await soon(waiting);
    await vault.writeFile("b.txt", bytes());
    index.touch("b.txt");
    assert.deepEqual(paths(await index.read()), ["a.txt", "b.txt"]);
    go();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(paths(await index.read()), ["a.txt", "b.txt"]);
  });

  it("starts anew after an import, also when it was reading at that moment", async () => {
    const memory = new MemoryBackend();
    const { vault } = await newVault(memory);
    let now = 0;
    const index = new VaultIndex(vault, () => {}, () => now);
    await index.read();
    const listObjects = memory.listObjects.bind(memory);
    let go = () => {};
    memory.listObjects = async (prefix) => {
      const found = await listObjects(prefix);
      if (prefix === "d/") await new Promise<void>((resolve) => (go = resolve));
      return found;
    };
    now = 61_000;
    await index.read();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await vault.writeFile("Photos/2019/01/imported.jpg", bytes());
    memory.listObjects = listObjects;
    index.forget();
    go();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(paths(await index.read()).includes("Photos/2019/01/imported.jpg"));
  });

  it("does not lose a change when the storage fails while it looks at it", async () => {
    const memory = new MemoryBackend();
    const { vault } = await newVault(memory);
    await vault.writeFile("a.txt", bytes());
    const index = new VaultIndex(vault, () => {});
    await index.read();
    for (const path of ["b.txt", "New/c.txt", "New/er/d.txt"]) {
      await vault.writeFile(path, bytes());
      index.touch(path);
    }
    const listObjects = memory.listObjects.bind(memory);
    let lists = 0;
    memory.listObjects = async (prefix) => {
      if (++lists > 1) throw new StorageUnavailableError("unplugged");
      return listObjects(prefix);
    };
    await assert.rejects(() => index.read(), StorageUnavailableError);
    memory.listObjects = listObjects;
    assert.deepEqual(paths(await index.read()), ["New", "New/c.txt", "New/er", "New/er/d.txt", "a.txt", "b.txt"]);
  });

  it("recovers from storage that was away, and says nothing after the vault was locked", async () => {
    const memory = new MemoryBackend();
    const { vault } = await newVault(memory);
    await vault.writeFile("a.txt", bytes());
    const index = new VaultIndex(vault, () => assert.fail("news from a locked vault"));
    const listObjects = memory.listObjects.bind(memory);
    memory.listObjects = async () => {
      throw new StorageUnavailableError("unplugged");
    };
    await assert.rejects(() => index.read(), StorageUnavailableError);
    memory.listObjects = listObjects;
    assert.deepEqual(paths(await index.read()), ["a.txt"]);
    index.touch("a.txt");
    vault.lock();
    await assert.rejects(() => index.read(), LockedError);
  });

  it("reads all of it again when another tab has taken away the folder it wanted to look into", async () => {
    const { vault, backend } = await newVault();
    await vault.writeFile("Folder/a.txt", bytes());
    await vault.writeFile("b.txt", bytes());
    const index = new VaultIndex(vault, () => {});
    await index.read();
    const other = await Vault.unlockWithPassword(backend, "pw");
    await other.moveFolder("Folder", "Elsewhere");
    index.touch("Folder/a.txt");
    assert.deepEqual(paths(await index.read()), ["Elsewhere", "Elsewhere/a.txt", "b.txt"]);

    // Also when it only looks at the folder above.
    await other.moveFolder("Elsewhere", "Back");
    index.touch("b.txt");
    assert.deepEqual(paths(await index.read()), ["Back", "Back/a.txt", "b.txt"]);
  });
});

describe("what the pages make of it", () => {
  const file = (path: string, modifiedAt?: number): Found => ({ path, kind: "file", size: 1, modifiedAt });
  const folder = (path: string): Found => ({ path, kind: "directory" });
  const december = Date.UTC(2026, 11, 20, 12);
  const folders: Folders = new Map([
    ["", [folder("Camera Roll"), folder("Papers"), file("beach.jpg", december), file("clip.MOV", december + 5), file("logo.svg", december), file("no date.png")]],
    ["Camera Roll", [folder("Camera Roll/2024")]],
    ["Camera Roll/2024", [folder("Camera Roll/2024/02")]],
    ["Camera Roll/2024/02", [file("Camera Roll/2024/02/one.jpg", december + 9), file("Camera Roll/2024/02/two.HEIC", december + 7)]],
    ["Papers", [file("Papers/Lease.pdf", december + 1), file("Papers/Été.txt", december + 3), folder("Papers/Old")]],
    ["Papers/Old", []],
  ]);
  const only = (items: Found[]) => items.map(({ path }) => path);

  it("latest photos: the newest by the time they were stored, without videos and drawings", () => {
    assert.deepEqual(only(latestPhotos(folders, 2).items), ["Camera Roll/2024/02/one.jpg", "Camera Roll/2024/02/two.HEIC"]);
    assert.equal(latestPhotos(folders, 2).total, 4);
    assert.deepEqual(only(latestPhotos(folders, 9).items).slice(2), ["beach.jpg", "no date.png"]);
    assert.deepEqual(latestPhotos(new Map([["", []]]), 5), { items: [], total: 0 });
  });

  it("photos by month: the month of the folder where there is one, and what has no date at the end", () => {
    assert.deepEqual(
      photosByMonth(folders).map(({ month, items }) => [month, only(items)]),
      [
        ["2026-12", ["clip.MOV", "beach.jpg"]],
        ["2024-02", ["Camera Roll/2024/02/one.jpg", "Camera Roll/2024/02/two.HEIC"]],
        [null, ["no date.png"]],
      ],
    );
    const month = (path: string) => monthOf(file(path, december));
    assert.equal(month("Photos/2019/01/a.jpg"), "2019-01");
    // Not every folder with a number is a month.
    assert.deepEqual(["2019/13/a.jpg", "2019/1/a.jpg", "12019/01/a.jpg", "2019/01/more/a.jpg", "1819/01/a.jpg"].map(month), Array(5).fill("2026-12"));
  });

  it("documents: everything else, the newest first", () => {
    assert.deepEqual(only(documents(folders)), ["Papers/Été.txt", "Papers/Lease.pdf", "logo.svg"]);
  });

  it("counts: the files in a folder with everything further down", () => {
    assert.deepEqual([...countFiles(folders, "")], [["Camera Roll", 2], ["Papers", 2]]);
    assert.deepEqual([...countFiles(folders, "Camera Roll")], [["2024", 2]]);
    assert.deepEqual([...countFiles(folders, "Papers")], [["Old", 0]]);
    // "Paper" is not above "Papers".
    assert.deepEqual([...countFiles(new Map([["", [folder("Paper"), folder("Papers")]], ["Paper", []], ["Papers", [file("Papers/a")]]]), "")], [["Paper", 0], ["Papers", 1]]);
  });

  it("search: in names, not in the way to them, whatever the letters look like", () => {
    assert.deepEqual(only(search(folders, "e\u0301TE\u0301", 10).hits), ["Papers/Été.txt"]);
    assert.deepEqual(only(search(folders, "papers", 10).hits), ["Papers"]);
    assert.deepEqual([search(folders, ".", 2).hits.length, search(folders, ".", 2).more], [2, true]);
  });
});
