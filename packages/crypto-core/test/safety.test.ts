/**
 * Regressions for the 0.6 audit: every way it found to lose a file, a password or a whole vault without a
 * word. Each test here failed before its fix.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  FormatError,
  GoogleDriveBackend,
  IntegrityError,
  LockedError,
  MemoryBackend,
  NameTakenError,
  NewerVersionError,
  NotFoundError,
  UnlockError,
  Vault,
  VaultExistsError,
  addPasskeyWrap,
  bytesSource,
  changePassword,
  createKeyBackup,
  directoryPath,
  encryptContent,
  exportVault,
  fsck,
  importArchive,
  listTrash,
  loadState,
  manifestFromWraps,
  moveToTrash,
  openKeyBackup,
  parseKeyBackup,
  removeWrap,
  repair,
  rotateRecoveryCode,
  unlockWithPasskey,
  type StorageBackend,
} from "../src/index.ts";
import { FakeDrive } from "./fake-drive.ts";
import { FAST_ARGON2, SlowBackend, read, readableWithZeroKey, text } from "./helpers.ts";
import { buildZip } from "./zip-fixture.ts";

const PASSWORD = "first password";

async function slowVault() {
  const backend = new SlowBackend();
  const created = await Vault.create(backend, PASSWORD, { argon2: FAST_ARGON2 });
  return { backend, ...created };
}

const opens = (backend: StorageBackend, password: string) =>
  Vault.unlockWithPassword(backend, password).then(
    () => true,
    (error: unknown) => {
      if (error instanceof UnlockError) return false;
      throw error;
    },
  );

const names = async (vault: Vault, path = "") => (await vault.list(path)).map((entry) => entry.name);

describe("locking while a write is running", () => {
  for (const path of ["root.txt", "Existing/in.txt", "Brand/new/in.txt"]) {
    it(`never stores ${path} under a wiped key, wherever the lock lands`, async () => {
      let locksInTime = 0;
      for (let at = 1; ; at++) {
        const { backend, vault } = await slowVault();
        await vault.mkdirp("Existing");
        backend.ops = 0;
        backend.hook = () => void (backend.ops === at && setImmediate(() => vault.lock()));
        const stored = await vault.writeFile(path, text("SECRET")).then(
          () => true,
          (error: unknown) => {
            assert.ok(error instanceof LockedError, `op ${at}: ${String(error)}`);
            return false;
          },
        );
        backend.hook = null;
        assert.deepEqual(readableWithZeroKey(backend, vault.vaultId), [], `op ${at}`);

        // Whatever the write reported has to be true for the next person who opens the vault.
        const again = await Vault.unlockWithPassword(backend, PASSWORD);
        assert.equal(await again.exists(path), stored, `op ${at}: reported ${stored}`);
        if (stored) assert.equal(read(await again.readFile(path)), "SECRET");
        else locksInTime++;
        if (backend.ops < at) break; // the write needed fewer operations than that: all cases covered
        assert.ok(at < 50);
      }
      assert.ok(locksInTime > 0, "no case where the lock came first, so this proved nothing");
    });
  }

  it("refuses every operation with the locked error, and says nothing about a missing or damaged file", async () => {
    const { vault } = await slowVault();
    await vault.writeFile("Folder/a.txt", text("a"));
    vault.lock();
    const calls: Array<[string, () => Promise<unknown>]> = [
      ["writeFile", () => vault.writeFile("b.txt", text("b"))],
      ["readFile", () => vault.readFile("Folder/a.txt")],
      ["readRange", () => vault.readRange("Folder/a.txt", 0, 1)],
      ["exists", () => vault.exists("Folder/a.txt")],
      ["sizeOf", () => vault.sizeOf("Folder/a.txt")],
      ["list", () => vault.list("Folder")],
      ["mkdirp", () => vault.mkdirp("New")],
      ["moveFile", () => vault.moveFile("Folder/a.txt", "b.txt")],
      ["moveFolder", () => vault.moveFolder("Folder", "Other")],
      ["removeFolder", () => vault.removeFolder("Folder")],
      ["deleteFile", () => vault.deleteFile("Folder/a.txt", { permanent: true })],
      ["updateManifest", () => vault.updateManifest((stored) => stored)],
      ["moveToTrash", () => moveToTrash(vault, "Folder/a.txt")],
      ["listTrash", () => listTrash(vault)],
      ["fsck", () => fsck(vault)],
      ["exportVault", () => exportVault(vault, () => {})],
    ];
    for (const [name, call] of calls) await assert.rejects(call, LockedError, name);
  });

  it("does not take a vault locked during a listing for a folder full of conflict copies", async () => {
    const { backend, vault } = await slowVault();
    await vault.writeFile("a.txt", text("a"));
    backend.hook = (op) => void (op === "list" && setImmediate(() => vault.lock()));
    await assert.rejects(() => vault.listDetailed(""), LockedError);
  });

  it("stops a Takeout import, and the next run finishes it without a second copy of anything", async () => {
    const { backend, vault } = await slowVault();
    const zip = await buildZip(
      [1, 2, 3, 4].map((i) => ({ name: `Takeout/Google Photos/Trip/p${i}.jpg`, data: text(`PHOTO ${i}`) })),
    );
    const state = await loadState(vault);
    let last = 0;
    await assert.rejects(
      () =>
        importArchive(vault, bytesSource(zip), "t.zip", state.checkpoint, state.index, {
          onProgress: ({ processed }) => {
            last = processed;
            if (processed === 3) vault.lock();
          },
        }),
      LockedError,
    );
    assert.equal(last, 3, "it went on to items that could only fail");
    assert.deepEqual(readableWithZeroKey(backend, vault.vaultId), []);

    const again = await Vault.unlockWithPassword(backend, PASSWORD);
    const { checkpoint, index } = await loadState(again); // nothing was saved before the lock
    const summary = await importArchive(again, bytesSource(zip), "t.zip", checkpoint, index);
    assert.equal(summary.failed, 0);
    assert.equal(summary.imported, 4);
    const [year] = await names(again, "Photos");
    const [month] = await names(again, `Photos/${year}`);
    assert.deepEqual(await names(again, `Photos/${year}/${month}`), ["p1.jpg", "p2.jpg", "p3.jpg", "p4.jpg"]);
  });
});

describe("creating a vault where there is one already", () => {
  it("refuses, and the old vault still opens", async () => {
    const { backend, vault } = await slowVault();
    await vault.writeFile("photo.jpg", text("the only copy"));
    await assert.rejects(() => Vault.create(backend, "other", { argon2: FAST_ARGON2 }), VaultExistsError);
    const again = await Vault.unlockWithPassword(backend, PASSWORD);
    assert.equal(read(await again.readFile("photo.jpg")), "the only copy");
  });

  it("takes a check that failed for an error, never for an empty place", async () => {
    const { backend } = await slowVault();
    const before = new Map(backend.objects);
    backend.hook = (op) => {
      if (op === "get" || op === "stat" || op === "list") throw new Error("storage did not answer");
    };
    await assert.rejects(() => Vault.create(backend, "other", { argon2: FAST_ARGON2 }), /did not answer/);
    await assert.rejects(() => Vault.inspect(backend), /did not answer/);
    assert.deepEqual(new Map(backend.objects), before);
  });

  it("refuses a damaged vault file, a newer one, and files whose vault file is gone", async () => {
    for (const [state, spoil] of [
      ["damaged", (b: MemoryBackend) => b.put("vault.obscura.json", text("{ half a fi"))],
      ["damaged", (b: MemoryBackend) => b.put("vault.obscura.json", text(""))],
      [
        "newer",
        async (b: MemoryBackend) => {
          const manifest = JSON.parse(read(await b.get("vault.obscura.json"))) as { version: number };
          await b.put("vault.obscura.json", text(JSON.stringify({ ...manifest, version: 2 })));
        },
      ],
      ["orphaned", (b: MemoryBackend) => b.delete("vault.obscura.json")],
    ] as Array<[string, (b: MemoryBackend) => Promise<void>]>) {
      const { backend } = await slowVault();
      await spoil(backend);
      const before = new Map(backend.objects);
      assert.equal((await Vault.inspect(backend)).state, state);
      await assert.rejects(() => Vault.create(backend, "other", { argon2: FAST_ARGON2 }), VaultExistsError, state);
      assert.deepEqual(new Map(backend.objects), before, state);
    }
  });

  it("does not mind other files in the folder", async () => {
    const backend = new MemoryBackend();
    await backend.put("holiday plans.txt", text("not ours"));
    assert.equal((await Vault.inspect(backend)).state, "empty");
    await Vault.create(backend, PASSWORD, { argon2: FAST_ARGON2 });
  });

  it("says that a vault is newer instead of opening it", async () => {
    const { backend, manifest } = await slowVault();
    await backend.put("vault.obscura.json", text(JSON.stringify({ ...manifest, version: 2 })));
    await assert.rejects(() => Vault.unlockWithPassword(backend, PASSWORD), NewerVersionError);
  });
});

describe("changing keys more than once", () => {
  const change = (vault: Vault, from: string, to: string) =>
    vault.updateManifest((stored) => changePassword(stored, from, to, { params: FAST_ARGON2 }));
  const rotate = async (vault: Vault) => {
    let secret = new Uint8Array();
    await vault.updateManifest((stored) => {
      const rotated = rotateRecoveryCode(stored, vault.masterKey);
      secret = new Uint8Array(rotated.recoverySecret);
      return rotated.manifest;
    });
    return secret;
  };

  it("keeps a new password when a new recovery phrase follows, and the other way round", async () => {
    const one = await slowVault();
    await change(one.vault, PASSWORD, "second password");
    await rotate(one.vault);
    assert.equal(await opens(one.backend, "second password"), true);
    assert.equal(await opens(one.backend, PASSWORD), false);

    const two = await slowVault();
    const phrase = await rotate(two.vault);
    await change(two.vault, PASSWORD, "second password");
    await Vault.unlockWithRecovery(two.backend, phrase);
    await assert.rejects(() => Vault.unlockWithRecovery(two.backend, two.recoveryCode), UnlockError);
  });

  it("asks for the password that is valid now, not the one from when the vault was opened", async () => {
    const { backend, vault } = await slowVault();
    await change(vault, PASSWORD, "second password");
    await assert.rejects(() => change(vault, PASSWORD, "third password"), UnlockError);
    await change(vault, "second password", "third password");
    assert.equal(await opens(backend, "third password"), true);
  });

  it("does not let a second session bring the old password back", async () => {
    const { backend, vault: tabA } = await slowVault();
    const tabB = await Vault.unlockWithPassword(backend, PASSWORD);
    await change(tabB, PASSWORD, "second password");
    assert.deepEqual(tabB.manifest, await Vault.readManifest(backend));
    assert.notDeepEqual(tabA.manifest, tabB.manifest);
    assert.deepEqual(await tabA.refreshManifest(), tabB.manifest);
    assert.deepEqual(tabA.manifest, tabB.manifest);
    await rotate(tabA);
    assert.equal(await opens(backend, "second password"), true);
    assert.equal(await opens(backend, PASSWORD), false);
  });

  it("keeps a passkey through a password change, and a revoked one stays gone", async () => {
    const { backend, vault } = await slowVault();
    const prf = new Uint8Array(32).fill(7);
    await vault.updateManifest((stored) => addPasskeyWrap(stored, vault.masterKey, prf, "cred-1"));
    await change(vault, PASSWORD, "second password");
    const wrap = (await Vault.readManifest(backend)).keyWraps.find((w) => w.type === "passkey");
    assert.ok(wrap, "the password change dropped the passkey");
    assert.ok(unlockWithPasskey(wrap, vault.vaultId, prf));

    await vault.updateManifest((stored) => removeWrap(stored, wrap.id));
    await rotate(vault);
    assert.ok(!(await Vault.readManifest(backend)).keyWraps.some((w) => w.type === "passkey"));
    assert.equal(await opens(backend, "second password"), true);
  });

  it("applies changes made at the same moment one after the other", async () => {
    const { backend, vault } = await slowVault();
    await Promise.all(
      ["cred-1", "cred-2", "cred-3"].map((id) =>
        vault.updateManifest((stored) => addPasskeyWrap(stored, vault.masterKey, new Uint8Array(32).fill(1), id)),
      ),
    );
    assert.equal((await Vault.readManifest(backend)).keyWraps.filter((w) => w.type === "passkey").length, 3);
  });

  it("carries on after a change that failed", async () => {
    const { backend, vault } = await slowVault();
    await assert.rejects(() => change(vault, "wrong", "x"), UnlockError);
    await change(vault, PASSWORD, "second password");
    assert.equal(await opens(backend, "second password"), true);
  });

  it("keeps fields it does not know", async () => {
    const { backend, vault, manifest } = await slowVault();
    const extended = {
      ...manifest,
      hint: "written by a later version",
      keyWraps: manifest.keyWraps.map((wrap) => ({ ...wrap, colour: "blue" })),
    };
    await backend.put("vault.obscura.json", text(JSON.stringify(extended)));
    await rotate(vault);
    const stored = JSON.parse(read(await backend.get("vault.obscura.json"))) as typeof extended;
    assert.equal(stored.hint, "written by a later version");
    assert.equal(stored.keyWraps.find((wrap) => wrap.type === "password")?.colour, "blue");
  });

  it("does not write over a vault that has taken this one's place", async () => {
    const { backend, vault } = await slowVault();
    const other = await slowVault();
    await backend.put("vault.obscura.json", await other.backend.get("vault.obscura.json"));
    await assert.rejects(() => rotate(vault), /different vault/);
    assert.equal((await Vault.readManifest(backend)).vaultId, other.vault.vaultId);
  });

  it("notices when the vault file did not land", async () => {
    const { backend, vault } = await slowVault();
    const put = backend.put.bind(backend);
    backend.put = async (path, data) => put(path, path === "vault.obscura.json" ? data.slice(0, 40) : data);
    await assert.rejects(() => rotate(vault), /not the one just saved/);
  });

  it("puts the keys that are valid now into a key backup", async () => {
    const { backend, vault } = await slowVault();
    const elsewhere = await Vault.unlockWithPassword(backend, PASSWORD);
    await change(elsewhere, PASSWORD, "second password");
    const backup = openKeyBackup(parseKeyBackup(createKeyBackup(await vault.refreshManifest())));
    const copy = new MemoryBackend();
    await Vault.restoreManifest(copy, backup);
    assert.equal(await opens(copy, "second password"), true);
    assert.equal(await opens(copy, PASSWORD), false);
  });
});

describe("a forgotten password", () => {
  it("is replaced with the phrase as proof, and everything else goes on working", async () => {
    const backend = new MemoryBackend();
    const { vault, recoveryCode } = await Vault.create(backend, PASSWORD, { argon2: FAST_ARGON2 });
    const prf = new Uint8Array(32).fill(7);
    await vault.addPasskey(prf, "credential");
    vault.lock();

    const opened = await Vault.unlockWithRecovery(backend, recoveryCode);
    await opened.resetPassword(recoveryCode, "a new one", { params: FAST_ARGON2 });
    assert.deepEqual([await opens(backend, PASSWORD), await opens(backend, "a new one")], [false, true]);
    await Vault.unlockWithRecovery(backend, recoveryCode);
    const manifest = await Vault.readManifest(backend);
    assert.equal(manifest.keyWraps.filter((wrap) => wrap.type === "password").length, 1);
    unlockWithPasskey(manifest.keyWraps.find((wrap) => wrap.type === "passkey")!, manifest.vaultId, prf);
  });

  it("is not replaced for the phrase of another vault, whoever has this one open", async () => {
    const backend = new MemoryBackend();
    const { vault } = await Vault.create(backend, PASSWORD, { argon2: FAST_ARGON2 });
    const other = await Vault.create(new MemoryBackend(), PASSWORD, { argon2: FAST_ARGON2 });
    await assert.rejects(() => vault.resetPassword(other.recoveryCode, "a new one", { params: FAST_ARGON2 }), UnlockError);
    assert.equal(await opens(backend, PASSWORD), true);
  });
});

describe("a manifest built from the wraps alone", () => {
  it("opens the vault with every way in, and its files", async () => {
    const { backend, vault, recoveryCode } = await slowVault();
    await vault.writeFile("Trip/a.txt", text("a"));
    const { vaultId, keyWraps } = vault.manifest;
    await backend.delete("vault.obscura.json");
    assert.equal((await Vault.inspect(backend)).state, "orphaned");

    await Vault.restoreManifest(backend, manifestFromWraps(vaultId, JSON.parse(JSON.stringify(keyWraps))));
    const again = await Vault.unlockWithPassword(backend, PASSWORD);
    assert.equal(read(await again.readFile("Trip/a.txt")), "a");
    await Vault.unlockWithRecovery(backend, recoveryCode);
  });

  it("is refused for wraps that make no sense, and opens nothing with another vault's", async () => {
    const { vault } = await slowVault();
    for (const wraps of [[], [null], [{ id: "x" }]]) assert.throws(() => manifestFromWraps("vlt_x", wraps as never), FormatError);
    const backend = new MemoryBackend();
    await Vault.restoreManifest(backend, manifestFromWraps("vlt_another", [...vault.manifest.keyWraps]));
    assert.equal(await opens(backend, PASSWORD), false);
  });
});

describe("restoring a key backup", () => {
  it("brings a vault back whose vault file is gone or damaged", async () => {
    for (const spoil of [
      (b: MemoryBackend) => b.delete("vault.obscura.json"),
      (b: MemoryBackend) => b.put("vault.obscura.json", text("garbage")),
    ]) {
      const { backend, vault, manifest } = await slowVault();
      await vault.writeFile("photo.jpg", text("still here"));
      const backup = createKeyBackup(manifest, { passphrase: "seal", argon2: FAST_ARGON2 });
      await spoil(backend);
      await Vault.restoreManifest(backend, openKeyBackup(parseKeyBackup(backup), { passphrase: "seal" }));
      const again = await Vault.unlockWithPassword(backend, PASSWORD);
      assert.equal(await again.ownsStoredFiles(), true);
      assert.equal(read(await again.readFile("photo.jpg")), "still here");
    }
  });

  it("never replaces another vault, and the same one only when told to", async () => {
    const { backend, vault, manifest } = await slowVault();
    const other = await slowVault();
    await assert.rejects(
      () => Vault.restoreManifest(backend, other.manifest, { replaceExisting: true }),
      VaultExistsError,
    );
    await vault.updateManifest((stored) => changePassword(stored, PASSWORD, "second password", { params: FAST_ARGON2 }));
    await assert.rejects(() => Vault.restoreManifest(backend, manifest), VaultExistsError);
    assert.equal(await opens(backend, "second password"), true);

    // This is what the person has to be asked about first: the old password is back.
    await Vault.restoreManifest(backend, manifest, { replaceExisting: true });
    assert.equal(await opens(backend, PASSWORD), true);
    assert.equal(await opens(backend, "second password"), false);
  });

  it("can tell that the files in a place belong to somebody else", async () => {
    const { manifest } = await slowVault();
    const wrong = new MemoryBackend();
    await Vault.restoreManifest(wrong, manifest);
    assert.equal(await (await Vault.unlockWithPassword(wrong, PASSWORD)).ownsStoredFiles(), false);
  });

  it("describes in the file what the apps really do", async () => {
    const { manifest, recoveryCode } = await slowVault();
    for (const options of [{}, { passphrase: "seal", argon2: FAST_ARGON2 }, { recoverySecret: recoveryCode }]) {
      const { readme } = parseKeyBackup(createKeyBackup(manifest, options));
      assert.match(readme.at(-1) as string, /Restore from a key backup/);
      assert.ok(!readme.join(" ").includes("put this file back as the vault manifest"));
    }
  });
});

describe("several writes into a folder that does not exist yet", () => {
  const stores: Array<[string, () => StorageBackend]> = [
    ["memory", () => new SlowBackend()],
    [
      "Drive",
      () => {
        const drive = new FakeDrive();
        return new GoogleDriveBackend({ getAccessToken: async () => "t", fetchImpl: drive.fetch });
      },
    ],
  ];
  for (const [kind, make] of stores) {
    it(`keeps every file on ${kind}`, async () => {
      const { vault } = await Vault.create(make(), PASSWORD, { argon2: FAST_ARGON2 });
      const files = Array.from({ length: 8 }, (_, i) => `${i}.jpg`);
      await Promise.all(files.map((name) => vault.writeFile(`2026/12/Holiday/${name}`, text(name))));
      assert.deepEqual(await names(vault, "2026/12/Holiday"), files);
      assert.deepEqual(await names(vault), ["2026"]);
      assert.equal((await fsck(vault)).healthy, true);
    });
  }

  it("follows the pointer that is in storage when another device was faster", async () => {
    const { backend, vault: phone } = await slowVault();
    const web = await Vault.unlockWithPassword(backend, PASSWORD);
    // Both looked and found no folder. The phone's pointer arrives between the web's write and its next step.
    const put = backend.put.bind(backend);
    let raced = false;
    backend.put = async (path, data) => {
      await put(path, data);
      if (raced || !path.endsWith(".obsd")) return;
      raced = true;
      backend.objects.delete(path);
      await phone.writeFile("Trip/phone.jpg", text("phone"));
    };
    await web.writeFile("Trip/web.jpg", text("web"));
    assert.deepEqual(await names(web, "Trip"), ["phone.jpg", "web.jpg"]);
  });
});

describe("a name that is taken", () => {
  it("is refused unless the caller decides otherwise", async () => {
    const { vault } = await slowVault();
    assert.equal(await vault.writeFile("a/IMG_1.jpg", text("camera")), "a/IMG_1.jpg");
    await assert.rejects(() => vault.writeFile("a/IMG_1.jpg", text("chat app")), NameTakenError);
    assert.equal(read(await vault.readFile("a/IMG_1.jpg")), "camera");

    assert.equal(await vault.writeFile("a/IMG_1.jpg", text("chat app"), "rename"), "a/IMG_1 (2).jpg");
    assert.equal(await vault.writeFile("a/IMG_1.jpg", text("edited"), "replace"), "a/IMG_1.jpg");
    assert.equal(read(await vault.readFile("a/IMG_1.jpg")), "edited");
    assert.equal(read(await vault.readFile("a/IMG_1 (2).jpg")), "chat app");
  });

  it("numbers the file, never the folder it is in", async () => {
    const { vault } = await slowVault();
    await vault.writeFile("my.photos/README", text("one"));
    assert.equal(await vault.writeFile("my.photos/README", text("two"), "rename"), "my.photos/README (2)");
  });

  it("goes to one of two writes that come at the same moment", async () => {
    const { vault } = await slowVault();
    const stored = await Promise.all(
      Array.from({ length: 6 }, (_, i) => vault.writeFile("IMG.jpg", text(String(i)), "rename")),
    );
    assert.equal(new Set(stored).size, 6);
    const contents = await Promise.all(stored.map(async (path) => read(await vault.readFile(path))));
    assert.deepEqual(contents.sort(), ["0", "1", "2", "3", "4", "5"]);

    const outcomes = await Promise.allSettled([
      vault.writeFile("once.txt", text("x")),
      vault.writeFile("once.txt", text("y")),
    ]);
    assert.deepEqual(outcomes.map((o) => o.status).sort(), ["fulfilled", "rejected"]);
  });

  it("stops a move, or gives way to the next free name", async () => {
    const { vault } = await slowVault();
    await vault.writeFile("a.txt", text("A"));
    await vault.writeFile("b.txt", text("B"));
    await assert.rejects(() => vault.moveFile("a.txt", "b.txt"), NameTakenError);
    assert.equal(read(await vault.readFile("a.txt")), "A");
    assert.equal(await vault.moveFile("a.txt", "b.txt", "rename"), "b (2).txt");
    assert.equal(read(await vault.readFile("b.txt")), "B");
    assert.equal(read(await vault.readFile("b (2).txt")), "A");
  });

  it("leaves no folders behind when the name itself is refused", async () => {
    const { vault } = await slowVault();
    await assert.rejects(() => vault.writeFile(`x/y/${"n".repeat(200)}`, text("n")), FormatError);
    await assert.rejects(() => vault.writeFile(`x/${"n".repeat(200)}/z.txt`, text("n")), FormatError);
    await assert.rejects(() => vault.moveFile("not there.txt", "x/y/z.txt"), NotFoundError);
    assert.deepEqual(await names(vault), []);
  });
});

describe("a name that somebody else takes at the last moment", () => {
  /** A store that can tell, and in which another device is faster the first `times` times. */
  class Rival extends MemoryBackend {
    times = 0;
    private overtake(path: string): boolean {
      if (this.times > 0 && !this.objects.has(path)) {
        this.times--;
        this.objects.set(path, text("theirs"));
      }
      return this.objects.has(path);
    }
    async create(path: string, _size: number, source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<boolean> {
      if (this.overtake(path)) return false;
      for await (const part of source) await this.put(path, part);
      return true;
    }
    override async move(from: string, to: string): Promise<void> {
      if (this.overtake(to)) throw new NameTakenError("an encrypted name");
      await super.move(from, to);
    }
  }
  const rivalVault = async () => {
    const backend = new Rival();
    const { vault } = await Vault.create(backend, PASSWORD, { argon2: FAST_ARGON2 });
    return { backend, vault };
  };

  it("is left alone, and the file gets the next free one", async () => {
    const { backend, vault } = await rivalVault();
    backend.times = 2;
    assert.equal(await vault.writeFile("a.txt", text("mine"), "rename"), "a (3).txt");
    assert.equal(read(await vault.readFile("a (3).txt")), "mine");
    backend.times = 1;
    assert.equal(await vault.moveFile("a (3).txt", "b.txt", "rename"), "b (2).txt");
    assert.equal(read(await vault.readFile("b (2).txt")), "mine");
    assert.equal([...backend.objects.values()].filter((data) => read(data) === "theirs").length, 3);
  });

  it("is an error with the real name when no other was allowed, and the file stays where it was", async () => {
    const { backend, vault } = await rivalVault();
    await vault.writeFile("a.txt", text("mine"));
    backend.times = 1;
    await assert.rejects(() => vault.moveFile("a.txt", "b.txt"), (error: Error) => error instanceof NameTakenError && /"b\.txt"/.test(error.message));
    backend.times = 1;
    await assert.rejects(() => vault.writeFile("c.txt", text("mine")), /"c\.txt"/);
    assert.equal(read(await vault.readFile("a.txt")), "mine");
  });

  it("does not go on for ever", async () => {
    const { backend, vault } = await rivalVault();
    await vault.writeFile("a.txt", text("mine"));
    backend.times = Infinity;
    await assert.rejects(() => vault.moveFile("a.txt", "b.txt", "rename"), NameTakenError);
    await assert.rejects(() => vault.writeFile("c.txt", text("mine"), "rename"), NameTakenError);
  });
});

describe("folders", () => {
  it("are renamed and moved with everything in them", async () => {
    const { vault } = await slowVault();
    await vault.writeFile("Trip/day 1/a.jpg", text("a"));
    await vault.moveFolder("Trip", "Iceland");
    await vault.moveFolder("Iceland", "2026/Travel/Iceland");
    assert.deepEqual(await names(vault), ["2026"]);
    assert.equal(read(await vault.readFile("2026/Travel/Iceland/day 1/a.jpg")), "a");
    assert.equal((await fsck(vault)).healthy, true);
  });

  it("do not replace another folder and do not move into themselves", async () => {
    const { vault } = await slowVault();
    await vault.writeFile("A/a.txt", text("a"));
    await vault.writeFile("B/b.txt", text("b"));
    await assert.rejects(() => vault.moveFolder("A", "B"), NameTakenError);
    await assert.rejects(() => vault.moveFolder("A", "A/inside"), /into itself/);
    await assert.rejects(() => vault.moveFolder("missing", "C"), NotFoundError);
    await vault.moveFolder("A", "A");
    assert.deepEqual(await names(vault), ["A", "B"]);
    assert.deepEqual(await names(vault, "B"), ["b.txt"]);
  });

  it("are never without a name when a rename is cut off", async () => {
    const { backend, vault } = await slowVault();
    await vault.writeFile("Before/a.txt", text("a"));
    backend.hook = (op) => {
      if (op === "delete") throw new Error("connection lost");
    };
    await assert.rejects(() => vault.moveFolder("Before", "After"), /connection lost/);
    backend.hook = null;
    assert.deepEqual(await names(vault), ["After", "Before"]);
    assert.equal(read(await vault.readFile("After/a.txt")), "a");
    assert.equal(read(await vault.readFile("Before/a.txt")), "a");
  });

  it("are only removed when they are empty", async () => {
    const { vault } = await slowVault();
    await vault.writeFile("Full/a.txt", text("a"));
    await vault.mkdirp("Empty");
    await assert.rejects(() => vault.removeFolder("Full"), /not empty/);
    await vault.removeFolder("Empty");
    assert.deepEqual(await names(vault), ["Full"]);
    assert.equal((await fsck(vault)).healthy, true);
  });
});

describe("names a sync tool left behind", () => {
  const styles = [" (1).obs", " (PC's conflicted copy 2026-12-23).obs", "-DESKTOP-AB12.obs"];

  async function withConflictCopies() {
    const made = await slowVault();
    await made.vault.writeFile("docs/a.txt", text("a"));
    await made.vault.writeFile("docs/b.txt", text("b"));
    await made.vault.writeFile("other/c.txt", text("c"));
    const [entry] = await made.vault.list("docs");
    const original = [...made.backend.objects.keys()].find((path) => path.endsWith(entry!.storedName)) as string;
    for (const style of styles) {
      await made.backend.put(original.replace(/\.obs$/, style), await made.backend.get(original));
    }
    return made;
  }

  it("are set aside and counted, and the folder opens", async () => {
    const { vault } = await withConflictCopies();
    const { entries, unreadable } = await vault.listDetailed("docs");
    assert.deepEqual(entries.map((e) => e.name), ["a.txt", "b.txt"]);
    assert.equal(unreadable.length, styles.length);
    assert.deepEqual((await vault.listDetailed("other")).unreadable, []);
  });

  it("are reported by an export, which carries on", async () => {
    const { vault } = await withConflictCopies();
    const summary = await exportVault(vault, () => {});
    assert.equal(summary.files, 3);
    assert.equal(summary.failures.length, styles.length);
    assert.ok(summary.failures.every(({ path }) => path.startsWith("docs/")));
  });

  it("are named by the integrity check", async () => {
    const { vault } = await withConflictCopies();
    const { findings } = await fsck(vault);
    assert.deepEqual(findings.map((f) => f.kind), styles.map(() => "undecryptable-name"));
  });

  it("do not include a file that only failed to answer", async () => {
    const { backend, vault } = await slowVault();
    await vault.writeFile("docs/a.txt", text("a"));
    backend.hook = (op) => {
      if (op === "list") throw new Error("503");
    };
    await assert.rejects(() => vault.listDetailed("docs"), /503/);
  });
});

describe("an export that meets a broken folder", () => {
  it("records it and saves everything else", async () => {
    const { backend, vault } = await slowVault();
    await vault.writeFile("broken/1.txt", text("1"));
    await vault.writeFile("whole/2.txt", text("2"));
    await vault.writeFile("root.txt", text("r"));
    const [folder] = await vault.list("");
    const pointer = [...backend.objects.keys()].find((path) => path.endsWith(folder!.storedName)) as string;
    const damaged = backend.objects.get(pointer) as Uint8Array;
    damaged[damaged.length - 1]! ^= 1;

    const summary = await exportVault(vault, () => {});
    assert.equal(summary.files, 2);
    assert.deepEqual(summary.failures.map((f) => f.path), ["broken"]);
  });
});

describe("reading part of a file", () => {
  it("gives exactly the bytes asked for, and nothing past the end", async () => {
    const { vault } = await Vault.create(new MemoryBackend(), PASSWORD, { argon2: FAST_ARGON2, chunkSize: 1024 });
    const data = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7) & 0xff);
    await vault.writeFile("v.bin", data);
    for (const [start, length] of [[0, 10], [1020, 10], [1024, 1024], [4990, 500], [0, 5000], [5000, 1], [9999, 5], [3, 0]] as const) {
      assert.deepEqual(await vault.readRange("v.bin", start, length), data.slice(start, start + length), `${start}+${length}`);
    }
  });
});

describe("listing sizes", () => {
  it("shows the plaintext size without opening each file", async () => {
    const { backend, vault } = await slowVault();
    for (const size of [0, 1, 262144, 262145, 600_000]) await vault.writeFile(`${size}.bin`, new Uint8Array(size));
    let reads = 0;
    backend.hook = (op) => void (op === "get" && reads++);
    const entries = await vault.list("");
    assert.deepEqual(
      Object.fromEntries(entries.map((e) => [e.name, e.size])),
      { "0.bin": 0, "1.bin": 1, "262144.bin": 262144, "262145.bin": 262145, "600000.bin": 600_000 },
    );
    assert.ok(entries.every((e) => typeof e.modifiedAt === "number"));
    assert.equal(reads, 0);
  });
});

describe("the integrity check", () => {
  it("finds a lost object on Drive as well as in memory", async () => {
    const drive = new FakeDrive();
    for (const backend of [
      new MemoryBackend(),
      new GoogleDriveBackend({ getAccessToken: async () => "t", fetchImpl: drive.fetch }),
    ]) {
      const { vault } = await Vault.create(backend, PASSWORD, { argon2: FAST_ARGON2 });
      await vault.writeFile("Trip/a.jpg", text("a"));
      await backend.put("d/ZZ/ORPHANORPHANORPHANORPHANORPHAN/lost.obs", text("lost"));
      const report = await fsck(vault);
      assert.deepEqual(report.findings.map((f) => f.kind), ["orphaned-directory"], backend.kind);
      // The vault file, a marker for the root and one for the folder, its pointer, the photo, the lost one.
      assert.equal(report.checkedObjects, 6, backend.kind);
    }
  });

  it("ignores what an operating system or a person puts beside the vault", async () => {
    const { backend, vault } = await slowVault();
    await backend.put("desktop.ini", text("x"));
    await backend.put("my own notes.txt", text("x"));
    await backend.put(`${directoryPath(vault.masterKey.macKey, "")}/.DS_Store`, text("x"));
    assert.equal((await fsck(vault)).healthy, true);
  });

  it("writes a lost vault file back while the vault is still open", async () => {
    const { backend, vault } = await slowVault();
    await vault.writeFile("a.txt", text("a"));
    await backend.delete("vault.obscura.json");
    const report = await fsck(vault);
    assert.deepEqual(report.findings.map((f) => f.kind), ["missing-manifest"]);
    assert.equal((await repair(vault, report)).repaired.length, 1);
    assert.equal(await opens(backend, PASSWORD), true);
  });

  it("does not call a file damaged because the storage did not answer", async () => {
    const { backend, vault } = await slowVault();
    await vault.writeFile("a.txt", text("a"));
    backend.hook = (op, path) => {
      if (op === "get" && path.endsWith(".obs")) throw new Error("503");
    };
    await assert.rejects(() => fsck(vault), /503/);
  });

  it("still finds a damaged file", async () => {
    const { backend, vault } = await slowVault();
    await vault.writeFile("a.txt", text("a"));
    const path = [...backend.objects.keys()].find((p) => p.endsWith(".obs")) as string;
    await backend.put(path, encryptContent(new Uint8Array(32).fill(9), vault.vaultId, text("a")));
    assert.deepEqual((await fsck(vault)).findings.map((f) => f.kind), ["unreadable-file"]);
    await assert.rejects(() => vault.readFile("a.txt"), IntegrityError);
  });
});

describe("import state", () => {
  it("is not taken for empty when it could not be read", async () => {
    const { backend, vault } = await slowVault();
    const zip = await buildZip([{ name: "p/a.jpg", data: text("a") }]);
    await importArchive(vault, bytesSource(zip), "one.zip", (await loadState(vault)).checkpoint, []);
    const again = await Vault.unlockWithPassword(backend, PASSWORD);
    let armed = 2;
    backend.hook = (op, path) => {
      if (op === "get" && path.endsWith(".obs") && --armed === 0) throw new Error("503");
    };
    await assert.rejects(() => loadState(again), /503/);
  });

  it("is moved aside when it is damaged, not written over", async () => {
    const { vault } = await slowVault();
    await vault.writeFile(".obscura/index/media.json", text("{ not json"), "replace");
    const { index } = await loadState(vault);
    assert.deepEqual(index, []);
    assert.deepEqual(await names(vault, ".obscura/index"), ["media.damaged.json"]);
  });
});
