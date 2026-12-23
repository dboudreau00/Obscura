/** The storage of the browser, in a browser: what a vault can rely on whatever happens to the tab. */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { BrowserContext, Page } from "playwright-core";
import { build } from "vite";

import { complaints, newProfile, startServer, tempDir } from "./harness.ts";

let base = "";

before(async () => {
  const root = tempDir();
  await build({
    configFile: false,
    logLevel: "error",
    build: {
      outDir: root,
      emptyOutDir: false,
      minify: false,
      lib: { entry: fileURLToPath(new URL("./backend-page.ts", import.meta.url)), formats: ["es"], fileName: "page" },
    },
  });
  writeFileSync(join(root, "index.html"), `<!doctype html><title>storage</title><link rel="icon" href="data:," /><script type="module" src="/page.js"></script>`);
  base = await startServer({}, root);
});

let shared: BrowserContext;
beforeEach(async () => {
  shared = await newProfile(base);
});

async function tab(inside = shared): Promise<Page> {
  const page = await inside.newPage();
  await page.goto("/");
  await page.waitForFunction(() => "t" in globalThis);
  return page;
}

describe("a vault in the browser's own storage", () => {
  it("behaves like every other store", async () => {
    const page = await tab();
    const result = await page.evaluate(async () => {
      const backend = await t.backend("conformance");
      const out: Record<string, unknown> = {};
      const data = t.bytes(5_000_000);
      await backend.put("d/AA/one/a.obs", data);
      await backend.put("vault.obscura.json", t.bytes(10));
      out.whole = t.same(await backend.get("d/AA/one/a.obs"), data);
      out.range = t.same(await backend.get("d/AA/one/a.obs", { start: 5, end: 9 }), data.slice(5, 10));
      out.pastTheEnd = (await backend.get("d/AA/one/a.obs", { start: 4_999_998, end: 6_000_000 })).length;
      out.stat = [await backend.stat("d/AA/one/a.obs"), await backend.stat("d/AA/one/b.obs"), await backend.stat("d/BB/x/b.obs")];
      out.missing = await t.failure(backend.get("d/AA/one/b.obs"));
      out.list = [await backend.list(""), await backend.list("d/"), await backend.list("d/AA/one/"), await backend.list("nowhere/")];
      out.sizes = (await backend.listObjects("d/")).map(({ size, modifiedAt }) => [size, typeof modifiedAt]);
      await backend.put("d/AA/one/a.obs", t.bytes(3, 9));
      out.replaced = [...(await backend.get("d/AA/one/a.obs"))];
      out.second = await backend.create("d/AA/one/a.obs", 1, [new Uint8Array(1)]);
      out.kept = (await backend.get("d/AA/one/a.obs")).length;
      out.first = await backend.create("d/AA/one/c.obs", 2, [new Uint8Array(1), new Uint8Array(1)]);
      await backend.move("d/AA/one/c.obs", "d/CC/two/d.obs");
      out.moved = await backend.list("d/");
      out.occupied = await t.failure(backend.move("d/AA/one/a.obs", "d/CC/two/d.obs"));
      out.still = await backend.list("d/");
      out.moveMissing = await t.failure(backend.move("d/AA/one/zzz.obs", "d/CC/two/e.obs"));
      await backend.delete("d/CC/two/d.obs");
      await backend.delete("d/CC/two/d.obs");
      out.after = await t.files("conformance");
      return out;
    });
    assert.deepEqual(result, {
      whole: true,
      range: true,
      pastTheEnd: 2,
      stat: [{ size: 5_000_000 }, null, null],
      missing: "not-found",
      list: [["d/AA/one/a.obs", "vault.obscura.json"], ["d/AA/one/a.obs"], ["d/AA/one/a.obs"], []],
      sizes: [[5_000_000, "number"]],
      replaced: [9, 40, 71],
      second: false,
      kept: 3,
      first: true,
      moved: ["d/AA/one/a.obs", "d/CC/two/d.obs"],
      occupied: "name-taken",
      still: ["d/AA/one/a.obs", "d/CC/two/d.obs"],
      moveMissing: "not-found",
      after: ["d/AA/one/a.obs 3", "vault.obscura.json 10"],
    });
  });

  it("leaves nothing of a write that fails, and the old object as it was", async () => {
    const page = await tab();
    const result = await page.evaluate(async () => {
      const backend = await t.backend("failing");
      await backend.put("d/old.obs", t.bytes(100));
      const broken = async function* () {
        yield t.bytes(1_000_000);
        throw new Error("source failed");
      };
      const failures = [];
      for (const path of ["d/old.obs", "d/new.obs"]) {
        failures.push(await t.failure(backend.putStream(path, 2_000_000, broken())));
        failures.push(await t.failure(backend.putStream(path, 50, [t.bytes(51)])));
        failures.push(await t.failure(backend.putStream(path, 50, [t.bytes(49)])));
        failures.push(await t.failure(backend.create(path === "d/old.obs" ? "d/x.obs" : path, 2_000_000, broken())));
      }
      return { failures, files: await t.files("failing"), old: t.same(await backend.get("d/old.obs"), t.bytes(100)) };
    });
    assert.deepEqual(result, {
      failures: ["Error", "error", "error", "Error", "Error", "error", "error", "Error"],
      files: ["d/old.obs 100"],
      old: true,
    });
  });

  it("does not show an object whose tab was closed in the middle, and gives its name to the next one", async () => {
    const [victim, page] = [await tab(), await tab()];
    await victim.evaluate(async () => {
      const backend = await t.backend("killed");
      await backend.put("d/old.obs", t.bytes(100));
      const endless = async function* (begun: () => void) {
        yield t.bytes(1_000_000);
        begun(); // asked for more, so the first part is written
        await new Promise(() => {});
      };
      const inTheMiddleOf = (path: string) => new Promise<void>((begun) => void backend.putStream(path, 2_000_000, endless(begun)));
      await Promise.all([inTheMiddleOf("d/new.obs"), inTheMiddleOf("d/old.obs")]);
    });
    await victim.close();
    const result = await page.evaluate(async () => {
      const backend = await t.backend("killed");
      const out: Record<string, unknown> = { list: await backend.list(""), old: (await backend.get("d/old.obs")).length };
      out.stored = await backend.create("d/new.obs", 3, [t.bytes(3)]);
      // Not every tab gets to clear up after itself. This is what one leaves behind that did not.
      const left = await (await (await (await t.folder("killed")).getDirectoryHandle("d")).getFileHandle(".tmp-gone.tmp", { create: true })).createWritable();
      await left.write(t.bytes(5));
      await left.close();
      out.hidden = await backend.list("");
      out.swept = await backend.sweep();
      // The browser holds on to what the closed tab was writing until that tab is really gone.
      for (let i = 0; i < 100 && (await t.files("killed")).length > 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await backend.sweep();
      }
      out.files = await t.files("killed");
      return out;
    });
    assert.deepEqual([result.list, result.old, result.stored], [["d/old.obs"], 100, true]);
    assert.deepEqual(result.hidden, ["d/new.obs", "d/old.obs"]);
    assert.ok((result.swept as number) > 0);
    assert.deepEqual(result.files, ["d/new.obs 3", "d/old.obs 100"]);
  });

  it("treats an empty file as none, whoever left it", async () => {
    const page = await tab();
    const result = await page.evaluate(async () => {
      const backend = await t.backend("empty");
      const d = await (await t.folder("empty")).getDirectoryHandle("d", { create: true });
      for (const name of ["pointer.obsd", "file.obs"]) await d.getFileHandle(name, { create: true });
      await (await t.folder("empty")).getFileHandle("vault.obscura.json", { create: true });
      return [
        await backend.list(""),
        await backend.stat("d/pointer.obsd"),
        await t.failure(backend.get("d/file.obs")),
        (await t.core.Vault.inspect(backend)).state,
        await backend.create("d/pointer.obsd", 1, [t.bytes(1)]),
        await backend.create("d/file.obs", 1, [t.bytes(1)]),
        await t.files("empty"),
      ];
    });
    assert.deepEqual(result, [[], null, "not-found", "empty", true, true, ["d/file.obs 1", "d/pointer.obsd 1", "vault.obscura.json 0"]]);
  });

  it("lets one of two tabs have a name, every time", async () => {
    const [one, two] = [await tab(), await tab()];
    const race = (page: Page, seed: number) =>
      page.evaluate(async (seed) => {
        const backend = await t.backend("race");
        const won: boolean[] = [];
        for (let i = 0; i < 25; i++) {
          // The same start in both tabs, and a write long enough to overlap.
          await new Promise((resolve) => setTimeout(resolve, 40 - (Date.now() % 40)));
          won.push(await backend.create(`d/${i}.obs`, 300_000, [t.bytes(300_000, seed)]));
        }
        return won;
      }, seed);
    const [first, second] = await Promise.all([race(one, 1), race(two, 2)]);
    const contents = await one.evaluate(async () => {
      const backend = await t.backend("race");
      return Promise.all(Array.from({ length: 25 }, async (_, i) => (await backend.get(`d/${i}.obs`, { start: 0, end: 0 }))[0]));
    });
    first.forEach((won, i) => {
      assert.notEqual(won, second[i], `round ${i}: ${won ? "both" : "neither"} stored it`);
      assert.equal(contents[i], won ? 1 : 2, `round ${i}: the loser's bytes are there`);
    });
    assert.ok(first.some(Boolean) && second.some(Boolean), "one tab won every round, so there was no race");
    assert.equal((await one.evaluate(() => t.files("race"))).length, 25);
  });

  it("says so when there is no room left, and keeps what was there", async () => {
    const profile = await newProfile(base);
    const page = await tab(profile);
    const session = await profile.newCDPSession(page);
    await session.send("Storage.overrideQuotaForOrigin", { origin: base, quotaSize: 3_000_000 });
    const result = await page.evaluate(async () => {
      const backend = await t.backend("full");
      await backend.put("d/old.obs", t.bytes(1_000_000));
      let read = 0;
      const large = async function* () {
        for (; read < 5; read++) yield t.bytes(1_000_000);
      };
      return [
        await t.failure(backend.put("d/new.obs", t.bytes(5_000_000))),
        await t.failure(backend.put("d/old.obs", t.bytes(5_000_000))),
        // Found out before anything is read, and not after the first gigabytes of a film.
        await t.failure(backend.create("d/film.obs", 5_000_000, large())),
        read,
        (await backend.get("d/old.obs")).length,
        await t.files("full"),
        // Trashing is a rename, so it works when there is no room for a copy.
        await backend.move("d/old.obs", "d/trash.obs").then(() => backend.list("")),
      ];
    });
    assert.deepEqual(result, ["storage-full", "storage-full", "storage-full", 0, 1_000_000, ["d/old.obs 1000000"], ["d/trash.obs"]]);
    await profile.close();
  });

  it("never takes storage that was cleared for an empty vault", async () => {
    const page = await tab();
    const result = await page.evaluate(async () => {
      const backend = await t.backend("cleared");
      await backend.put("vault.obscura.json", t.bytes(10));
      await (await navigator.storage.getDirectory()).removeEntry("cleared", { recursive: true });
      return [
        await t.failure(t.core.Vault.inspect(backend)),
        await t.failure(backend.stat("d/a.obs")),
        await t.failure(backend.list("")),
        await t.failure(backend.put("d/a.obs", t.bytes(1))),
        await t.failure(backend.delete("d/a.obs")),
      ];
    });
    assert.deepEqual(result, Array(5).fill("storage-unavailable"));
  });

  it("reads an object that is replaced while it is being read", async () => {
    const page = await tab();
    const failures = await page.evaluate(async () => {
      const backend = await t.backend("busy");
      await backend.put("d/a.obs", t.bytes(200_000, 1));
      let done = false;
      const writing = (async () => {
        for (let i = 0; i < 60; i++) await backend.put("d/a.obs", t.bytes(200_000 + i, i));
        done = true;
      })();
      const failures: string[] = [];
      while (!done) failures.push(await t.failure(backend.get("d/a.obs")));
      await writing;
      return failures.filter((failure) => failure !== "nothing");
    });
    assert.deepEqual(failures, []);
  });
});

describe("a browser that does not rename files", () => {
  for (const [how, spoil] of [
    ["has no way to", () => void delete (FileSystemFileHandle.prototype as { move?: unknown }).move],
    [
      "refuses to",
      () => {
        (FileSystemFileHandle.prototype as { move?: unknown }).move = () => Promise.reject(new DOMException("no", "NotSupportedError"));
      },
    ],
  ] as const) {
    it(`gets there without it when it ${how}`, async () => {
      const page = await tab();
      await page.evaluate(spoil);
      const result = await page.evaluate(async () => {
        const name = `norename-${Math.random()}`;
        const backend = await t.backend(name);
        const { vault } = await t.core.Vault.create(backend, "pw", { argon2: { m: 1024, t: 1, p: 1 } });
        await vault.writeFile("Trip/a.jpg", t.bytes(3_000_000));
        const { id } = await t.core.moveToTrash(vault, "Trip/a.jpg");
        await t.core.restoreFromTrash(vault, id);
        await vault.moveFile("Trip/a.jpg", "b.jpg");
        return {
          same: t.same(await vault.readFile("b.jpg"), t.bytes(3_000_000)),
          taken: await backend.create("vault.obscura.json", 1, [t.bytes(1)]),
          healthy: (await t.core.fsck(vault, { deep: true })).healthy,
          leftovers: (await t.files(name)).filter((file) => /\.tmp|crswap| 0$/.test(file)),
        };
      });
      assert.deepEqual(result, { same: true, taken: false, healthy: true, leftovers: [] });
    });
  }

  it("still lets only one of two tabs have a name", async () => {
    const pages = [await tab(), await tab()];
    const results = await Promise.all(
      pages.map((page) =>
        page.evaluate(async () => {
          delete (FileSystemFileHandle.prototype as { move?: unknown }).move;
          const backend = await t.backend("race-norename");
          const won: boolean[] = [];
          for (let i = 0; i < 15; i++) {
            await new Promise((resolve) => setTimeout(resolve, 40 - (Date.now() % 40)));
            won.push(await backend.create(`d/${i}.obs`, 300_000, [t.bytes(300_000)]));
          }
          return won;
        }),
      ),
    );
    results[0]!.forEach((won, i) => assert.notEqual(won, results[1]![i], `round ${i}`));
  });
});

describe("a path the browser cannot open", () => {
  // Chrome on Windows answers "not found" for a file it lists, once its path has 260 characters. No test can
  // pick a real folder, so this makes the browser's own storage behave the same for long names.
  const shorten = () => {
    const long = (name: string) => name.length > 60;
    const missing = () => Promise.reject(new DOMException("not found", "NotFoundError"));
    const dir = FileSystemDirectoryHandle.prototype;
    const open = dir.getFileHandle;
    dir.getFileHandle = function (name, options) {
      return long(name) ? missing() : open.call(this, name, options);
    };
    const remove = dir.removeEntry;
    dir.removeEntry = function (name, options) {
      return long(name) ? missing() : remove.call(this, name, options);
    };
    const file = FileSystemFileHandle.prototype as FileSystemFileHandle & { move: (...args: unknown[]) => Promise<void> };
    const move = file.move;
    file.move = function (...args) {
      return long(String(args.at(-1))) ? missing() : move.apply(this, args);
    };
    const read = file.getFile;
    file.getFile = function () {
      return long(this.name) ? missing() : read.call(this);
    };
  };

  it("is named as the reason, for reading and for writing, and nothing is left behind", async () => {
    const page = await tab();
    const long = `${"x".repeat(80)}.obs`;
    await page.evaluate(async (long) => {
      const backend = await t.backend("long", "folder");
      await backend.put(`d/${long}`, t.bytes(10));
      await backend.put("d/short.obs", t.bytes(10));
    }, long);
    await page.evaluate(shorten);
    const result = await page.evaluate(async (long) => {
      const backend = await t.backend("long", "folder");
      return [
        await backend.list("d/"),
        await t.failure(backend.get(`d/${long}`)),
        await t.failure(backend.put(`d/y${long}`, t.bytes(10))),
        await t.failure(backend.move("d/short.obs", `d/y${long}`)),
        await t.failure(backend.delete(`d/${long}`)),
        await backend.list("d/"),
      ];
    }, long);
    const both = ["d/short.obs", `d/${long}`];
    assert.deepEqual(result, [both, "path-too-long", "path-too-long", "path-too-long", "path-too-long", both]);
  });
});

describe("the crypto worker", () => {
  it("refuses requests from an earlier opening, and stores nothing for them", async () => {
    const page = await tab();
    const result = await page.evaluate(async () => {
      const client = new t.VaultClient();
      const file = (name: string) => new File(["private"], name);
      const mine = await client.open({ kind: "browser", directory: "mine", create: true });
      await mine.call("create", { password: "private password" });
      await mine.call("upload", { items: [{ path: "a.txt", file: file("a.txt") }], folders: [] });
      const shared = await client.open({ kind: "browser", directory: "shared", create: true });
      await shared.call("create", { password: "shared password" });
      const refused = await Promise.all([
        t.failure(mine.call("upload", { items: [{ path: "b.txt", file: file("b.txt") }], folders: [] })),
        t.failure(mine.call("list", { path: "" })),
        t.failure(mine.call("mkdir", { path: "x" })),
        t.failure(mine.call("lock", {})),
        t.failure(client.call(null, "list", { path: "" })),
      ]);
      return { refused, shared: (await shared.call("list", { path: "" })).entries.length };
    });
    assert.deepEqual(result, { refused: Array(5).fill("other-vault"), shared: 0 });
  });

  it("does not open another vault while files are on their way", async () => {
    const page = await tab();
    const result = await page.evaluate(async () => {
      const client = new t.VaultClient();
      const place = await client.open({ kind: "browser", directory: "busy", create: true });
      await place.call("create", { password: "a password" });
      const items = Array.from({ length: 5 }, (_, i) => ({ path: `${i}.bin`, file: new File([t.bytes(4_000_000)], `${i}.bin`) }));
      const upload = place.call("upload", { items, folders: [] });
      const refused = await t.failure(client.open({ kind: "memory" }));
      const { stored } = await upload;
      const afterwards = await t.failure(client.open({ kind: "memory" }));
      return { refused, stored: stored.length, afterwards };
    });
    assert.deepEqual(result, { refused: "busy", stored: 5, afterwards: "nothing" });
  });

  it("stops an upload that waits for another tab to store the same name", async () => {
    const page = await tab();
    const result = await page.evaluate(async () => {
      const place = await new t.VaultClient().open({ kind: "memory" });
      const { vaultId } = await place.call("create", { password: "a password" });
      let letGo = () => {};
      await new Promise<void>((held) => {
        void navigator.locks.request(`obscura:name:${vaultId}:a.txt`, () => {
          held();
          return new Promise<void>((resolve) => (letGo = resolve));
        });
      });
      const stop = new AbortController();
      const upload = place.call("upload", { items: [{ path: "a.txt", file: new File(["a"], "a.txt") }], folders: [] }, { signal: stop.signal });
      await new Promise((resolve) => setTimeout(resolve, 100));
      stop.abort();
      const { stored, stopped } = await upload;
      letGo();
      return { stored, stopped };
    });
    assert.deepEqual(result, { stored: [], stopped: "Stopped." });
  });

  it("changes the keys only while nobody is storing anything, in any tab", async () => {
    const [one, two] = [await tab(), await tab()];
    await one.evaluate(async () => {
      const place = await new t.VaultClient().open({ kind: "browser", directory: "locks", create: true });
      await place.call("create", { password: "a password" });
      Object.assign(window, { place });
    });
    const order = await two.evaluate(async () => {
      const place = await new t.VaultClient().open({ kind: "browser", directory: "locks", create: false });
      const { vaultId } = await place.call("unlock", { password: "a password" });
      const order: string[] = [];
      // Somebody storing a file, as far as the lock is concerned.
      let finish = () => {};
      const storing = navigator.locks.request(`obscura:vault:${vaultId}`, { mode: "shared" }, () => new Promise<void>((resolve) => (finish = resolve)));
      await new Promise((resolve) => setTimeout(resolve, 50));
      await place.call("mkdir", { path: "side by side" }).then(() => order.push("folder"));
      const change = place.call("changePassword", { proof: { password: "a password" }, next: "another password" }).then(() => order.push("password"));
      await new Promise((resolve) => setTimeout(resolve, 2500));
      order.push("file done");
      finish();
      await Promise.all([storing, change]);
      return order;
    });
    assert.deepEqual(order, ["folder", "file done", "password"]);
  });

  it("keeps both files when two tabs store one name at the same time, large ones too", async () => {
    const tabs = [await tab(), await tab()];
    await tabs[0]!.evaluate(async () => {
      const place = await new t.VaultClient().open({ kind: "browser", directory: "same-name", create: true });
      await place.call("create", { password: "a password" });
    });
    // Several times over: a large file must not lose the race for "IMG (2)", "IMG (3)" and so on until it gives up.
    const folders = ["one", "two", "three", "four"];
    const results = await Promise.all(
      tabs.map((page, seed) =>
        page.evaluate(
          async ([seed, folders]) => {
            const place = await new t.VaultClient().open({ kind: "browser", directory: "same-name", create: false });
            await place.call("unlock", { password: "a password" });
            const out = [];
            for (const folder of folders) {
              await new Promise((resolve) => setTimeout(resolve, 2000 - (Date.now() % 2000)));
              const items = Array.from({ length: 6 }, (_, i) => ({ path: `${folder}/IMG.jpg`, file: new File([t.bytes(i % 2 ? 20_000 : 3_000_000, seed)], "IMG.jpg") }));
              out.push(await place.call("upload", { items, folders: [] }));
            }
            return out;
          },
          [seed, folders] as const,
        ),
      ),
    );
    assert.deepEqual(results.flat().flatMap(({ failures }) => failures), []);
    const all = results.flat().flatMap(({ stored }) => stored);
    assert.equal(new Set(all).size, 12 * folders.length, all.join("\n"));
    const listed = await tabs[0]!.evaluate(async (folders) => {
      const place = await new t.VaultClient().open({ kind: "browser", directory: "same-name", create: false });
      await place.call("unlock", { password: "a password" });
      const { report } = await place.call("check", { deep: true });
      const files = [];
      for (const path of folders) files.push((await place.call("list", { path })).entries.length);
      return { files, healthy: report.healthy };
    }, folders);
    assert.deepEqual(listed, { files: folders.map(() => 12), healthy: true });
  });
});

it("made the browser complain about nothing", () => assert.deepEqual(complaints, []));
