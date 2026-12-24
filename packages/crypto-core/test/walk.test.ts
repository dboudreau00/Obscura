/** One look at everything in a vault: what the search, the photos and the counts are made from. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  GoogleDriveBackend,
  LockedError,
  MemoryBackend,
  NotFoundError,
  ROOT_DIR_ID,
  StorageUnavailableError,
  Vault,
  directoryPath,
  moveToTrash,
  type StorageBackend,
} from "../src/index.ts";
import { FakeDrive } from "./fake-drive.ts";
import { FAST_ARGON2, text } from "./helpers.ts";

async function newVault(backend: StorageBackend): Promise<Vault> {
  return (await Vault.create(backend, "pw", { argon2: FAST_ARGON2 })).vault;
}

async function walked(vault: Vault, from?: string): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for await (const { path, entries } of vault.walk(from)) {
    assert.ok(!(path in out), `${path} came twice`);
    out[path] = entries.map((entry) => entry.name);
  }
  return out;
}

/** Where the record of a folder is stored. */
async function recordOf(vault: Vault, parentId: string, listing: string, name: string): Promise<string> {
  const entry = (await vault.list(listing)).find((one) => one.name === name);
  assert.ok(entry, `no folder ${name}`);
  return `${directoryPath(vault.masterKey.macKey, parentId)}/${entry.storedName}`;
}

describe("walking through a vault", () => {
  it("gives every folder once, after the one it is in, with what a listing gives", async () => {
    const vault = await newVault(new MemoryBackend());
    await vault.writeFile("a.txt", text("a"));
    await vault.writeFile("Photos/2026/12/b.jpg", text("bb"));
    await vault.writeFile("Photos/c.jpg", text("ccc"));
    await vault.mkdirp("Empty");
    assert.deepEqual(Object.keys(await walked(vault)), ["", "Empty", "Photos", "Photos/2026", "Photos/2026/12"]);
    for await (const { path, entries, unreadable } of vault.walk()) {
      assert.deepEqual({ entries, unreadable }, await vault.listDetailed(path), path);
    }
  });

  it("can start further down, and leaves out the vault's own folder", async () => {
    const vault = await newVault(new MemoryBackend());
    await vault.writeFile("Photos/2026/12/b.jpg", text("b"));
    await vault.writeFile("Photos/2026/12/gone.jpg", text("gone"));
    await vault.writeFile("Other/a.txt", text("a"));
    await moveToTrash(vault, "Photos/2026/12/gone.jpg");
    assert.deepEqual(await walked(vault, "Photos/2026"), { "Photos/2026": ["12"], "Photos/2026/12": ["b.jpg"] });
    assert.deepEqual(Object.keys(await walked(vault)), ["", "Other", "Photos", "Photos/2026", "Photos/2026/12"]);
    assert.deepEqual((await walked(vault))[""], ["Other", "Photos"]);
    await assert.rejects(() => walked(vault, "Nowhere"), NotFoundError);
  });

  it("gives the same where the storage cannot list sizes", async () => {
    const memory = new MemoryBackend();
    const plain: StorageBackend = {
      kind: "plain",
      get: (path, range) => memory.get(path, range),
      put: (path, data) => memory.put(path, data),
      list: (prefix) => memory.list(prefix),
      delete: (path) => memory.delete(path),
      stat: (path) => memory.stat(path),
    };
    const vault = await newVault(plain);
    await vault.writeFile("One/Two/a.txt", text("a"));
    assert.deepEqual(await walked(vault), { "": ["One"], One: ["Two"], "One/Two": ["a.txt"] });
  });

  it("asks Google Drive for a list or two and one record per folder, however deep they are", async () => {
    const drive = new FakeDrive();
    const device = () => new GoogleDriveBackend({ getAccessToken: async () => "token", fetchImpl: drive.fetch, sleep: async () => {} });
    const first = await newVault(device());
    for (let month = 1; month <= 12; month++) await first.writeFile(`Camera Roll/2026/${String(month).padStart(2, "0")}/IMG.jpg`, text("x"));

    const vault = await Vault.unlockWithPassword(device(), "pw");
    drive.log.length = 0;
    assert.equal(Object.keys(await walked(vault)).length, 15);
    // 14 folders below the top: a record each, and a few requests to find the way to the store. Folder by folder it was
    // a list for each and the records of all folders above it once more.
    assert.ok(drive.log.length <= 14 + 6, `${drive.log.length} requests: ${drive.log.join(", ")}`);

    drive.log.length = 0;
    assert.equal(Object.keys(await walked(vault)).length, 15);
    assert.ok(drive.log.length <= 3, `the second time ${drive.log.length} requests: ${drive.log.join(", ")}`);
  });

  it("notices a folder that was replaced by another one of the same name", async () => {
    const backend = new MemoryBackend();
    const vault = await newVault(backend);
    await vault.writeFile("Folder/old.txt", text("old"));
    await walked(vault);
    const other = await Vault.unlockWithPassword(backend, "pw");
    await other.moveFolder("Folder", "Elsewhere");
    await new Promise((resolve) => setTimeout(resolve, 5)); // a clock that stands still would say it is the same
    await other.writeFile("Folder/new.txt", text("new"));
    assert.deepEqual(await walked(vault), { "": ["Elsewhere", "Folder"], Elsewhere: ["old.txt"], Folder: ["new.txt"] });
  });

  it("leaves out a folder whose record is damaged, and shows the others", async () => {
    const backend = new MemoryBackend();
    const vault = await newVault(backend);
    await vault.writeFile("Broken/a.txt", text("a"));
    await vault.writeFile("Whole/b.txt", text("b"));
    await backend.put(await recordOf(vault, ROOT_DIR_ID, "", "Broken"), text("not a record"));
    assert.deepEqual(await walked(vault), { "": ["Broken", "Whole"], Whole: ["b.txt"] });
  });

  it("does not take storage that has failed for an empty folder", async () => {
    const backend = new MemoryBackend();
    const vault = await newVault(backend);
    await vault.writeFile("Folder/a.txt", text("a"));
    const record = await recordOf(vault, ROOT_DIR_ID, "", "Folder");
    const get = backend.get.bind(backend);
    backend.get = async (path, range) => {
      if (path === record) throw new StorageUnavailableError("unplugged");
      return get(path, range);
    };
    await assert.rejects(() => walked(vault), StorageUnavailableError);
  });

  it("comes to an end in a vault whose folders lead in a circle", async () => {
    const backend = new MemoryBackend();
    const vault = await newVault(backend);
    await vault.writeFile("Outer/Inner/a.txt", text("a"));
    // The record of the inner folder now says that it is the outer one.
    const outer = await recordOf(vault, ROOT_DIR_ID, "", "Outer");
    const inner = await recordOf(vault, await vault.readPointerAt(outer), "Outer", "Inner");
    await backend.put(inner, await backend.get(outer));
    assert.deepEqual(await walked(vault), { "": ["Outer"], Outer: ["Inner"] });
  });

  it("stops when the vault is locked in the middle", async () => {
    const vault = await newVault(new MemoryBackend());
    await vault.writeFile("One/a.txt", text("a"));
    await assert.rejects(async () => {
      for await (const { path } of vault.walk()) if (path === "") vault.lock();
    }, LockedError);
  });
});
