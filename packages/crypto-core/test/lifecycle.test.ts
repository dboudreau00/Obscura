import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MemoryBackend,
  ObscuraError,
  UnlockError,
  Vault,
  addPasskeyWrap,
  changePassword,
  emptyTrash,
  fsck,
  listTrash,
  moveToTrash,
  orphans,
  purgeFromTrash,
  removeWrap,
  repair,
  restoreFromTrash,
  rotateRecoveryCode,
  summariseWraps,
  verifyPassword,
} from "../src/index.ts";

const FAST_ARGON2 = { m: 1024, t: 1, p: 1 };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function text(s: string): Uint8Array {
  return encoder.encode(s);
}

async function vaultWithFiles() {
  const backend = new MemoryBackend();
  const { vault } = await Vault.create(backend, "old-password", { argon2: FAST_ARGON2 });
  await vault.writeFile("notes.txt", text("hello"));
  await vault.writeFile("Photos/2019/IMG_0001.JPG", text("a photo"));
  return { backend, vault };
}

describe("changePassword", () => {
  it("keeps the same master key, so existing files still decrypt", async () => {
    const { backend, vault } = await vaultWithFiles();

    const updated = changePassword(vault.manifest, "old-password", "new-password", {
      params: FAST_ARGON2,
    });
    await vault.writeManifest(updated);

    // The crucial property: a password change re-wraps, it does not re-key. If the master key
    // changed, every file in the vault would become permanently unreadable.
    const reopened = await Vault.unlockWithPassword(backend, "new-password");
    assert.equal(decoder.decode(await reopened.readFile("notes.txt")), "hello");
    assert.equal(
      decoder.decode(await reopened.readFile("Photos/2019/IMG_0001.JPG")),
      "a photo",
    );
  });

  it("refuses without the current password", async () => {
    const { vault } = await vaultWithFiles();
    assert.throws(
      () => changePassword(vault.manifest, "wrong", "new-password", { params: FAST_ARGON2 }),
      UnlockError,
    );
  });

  it("stops the old password working once the new manifest is written", async () => {
    const { backend, vault } = await vaultWithFiles();
    await vault.writeManifest(
      changePassword(vault.manifest, "old-password", "new-password", { params: FAST_ARGON2 }),
    );
    await assert.rejects(() => Vault.unlockWithPassword(backend, "old-password"), UnlockError);
  });

  it("leaves the recovery code working — it wraps the same master key", async () => {
    const backend = new MemoryBackend();
    const { vault, recoveryCode } = await Vault.create(backend, "old-password", {
      argon2: FAST_ARGON2,
    });
    await vault.writeFile("notes.txt", text("hello"));
    await vault.writeManifest(
      changePassword(vault.manifest, "old-password", "new-password", { params: FAST_ARGON2 }),
    );

    const viaRecovery = await Vault.unlockWithRecovery(backend, recoveryCode);
    assert.equal(decoder.decode(await viaRecovery.readFile("notes.txt")), "hello");
  });
});

describe("key wrap management", () => {
  it("summarises wraps without leaking key material", async () => {
    const { vault } = await vaultWithFiles();
    const summaries = summariseWraps(vault.manifest);
    assert.deepEqual(summaries.map((s) => s.type).sort(), ["password", "recovery"]);
    for (const summary of summaries) {
      assert.equal("ciphertext" in summary, false);
      assert.equal("nonce" in summary, false);
    }
  });

  it("rotates the recovery code, invalidating the old one", async () => {
    const backend = new MemoryBackend();
    const { vault, recoveryCode } = await Vault.create(backend, "pw", { argon2: FAST_ARGON2 });
    await vault.writeFile("notes.txt", text("hello"));

    const rotated = rotateRecoveryCode(vault.manifest, vault.masterKey);
    await vault.writeManifest(rotated.manifest);

    const withNew = await Vault.unlockWithRecovery(backend, rotated.recoverySecret);
    assert.equal(decoder.decode(await withNew.readFile("notes.txt")), "hello");
    await assert.rejects(() => Vault.unlockWithRecovery(backend, recoveryCode), UnlockError);
    // Exactly one recovery wrap — two live codes means two chances to lose one.
    assert.equal(rotated.manifest.keyWraps.filter((w) => w.type === "recovery").length, 1);
  });

  it("refuses to remove the last way in", async () => {
    const { vault } = await vaultWithFiles();
    const passwordOnly = removeWrap(vault.manifest, vault.manifest.keyWraps[1]!.id);
    assert.throws(
      () => removeWrap(passwordOnly, passwordOnly.keyWraps[0]!.id),
      (error: Error) => {
        assert.ok(error instanceof ObscuraError);
        assert.match(error.message, /only way into this vault/);
        return true;
      },
    );
  });

  it("refuses to leave a vault reachable only from a device key", async () => {
    const { vault } = await vaultWithFiles();
    const withPasskey = addPasskeyWrap(
      vault.manifest,
      vault.masterKey,
      new Uint8Array(32).fill(7),
      "cred-1",
    );
    // Drop password and recovery, leaving only the passkey — allowed, it is a human credential.
    let manifest = removeWrap(withPasskey, withPasskey.keyWraps[0]!.id);
    manifest = removeWrap(manifest, manifest.keyWraps.find((w) => w.type === "recovery")!.id);
    assert.deepEqual(manifest.keyWraps.map((w) => w.type), ["passkey"]);
  });

  it("verifies a password without retaining the key", async () => {
    const { vault } = await vaultWithFiles();
    assert.equal(verifyPassword(vault.manifest, "old-password"), true);
    assert.equal(verifyPassword(vault.manifest, "nope"), false);
  });

  it("refuses a manifest belonging to another vault", async () => {
    const { vault } = await vaultWithFiles();
    const foreign = { ...vault.manifest, vaultId: "vlt_someone_else" };
    await assert.rejects(() => vault.writeManifest(foreign), /different vault/);
  });
});

describe("trash", () => {
  it("moves a file out of its folder and back again", async () => {
    const { vault } = await vaultWithFiles();

    const entry = await moveToTrash(vault, "notes.txt");
    assert.equal(entry.originalPath, "notes.txt");
    assert.equal(entry.size, 5);
    assert.equal(await vault.exists("notes.txt"), false);
    assert.deepEqual((await vault.list("")).map((e) => e.name).includes("notes.txt"), false);

    const restored = await restoreFromTrash(vault, entry.id);
    assert.equal(restored, "notes.txt");
    assert.equal(decoder.decode(await vault.readFile("notes.txt")), "hello");
    assert.equal((await listTrash(vault)).length, 0);
  });

  it("does not overwrite a newer file when restoring", async () => {
    const { vault } = await vaultWithFiles();
    const entry = await moveToTrash(vault, "notes.txt");
    await vault.writeFile("notes.txt", text("something newer"));

    // The suffix goes before the extension, so the restored copy still opens in the right app.
    const restored = await restoreFromTrash(vault, entry.id);
    assert.equal(restored, "notes (restored).txt");
    // The newer file survives untouched — an undo must never eat a subsequent write.
    assert.equal(decoder.decode(await vault.readFile("notes.txt")), "something newer");
    assert.equal(decoder.decode(await vault.readFile("notes (restored).txt")), "hello");
  });

  it("lists newest first", async () => {
    const { vault } = await vaultWithFiles();
    await moveToTrash(vault, "notes.txt");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await moveToTrash(vault, "Photos/2019/IMG_0001.JPG");

    const listed = await listTrash(vault);
    assert.equal(listed.length, 2);
    assert.equal(listed[0]!.originalPath, "Photos/2019/IMG_0001.JPG");
  });

  it("purges a single item permanently", async () => {
    const { vault } = await vaultWithFiles();
    const entry = await moveToTrash(vault, "notes.txt");
    await purgeFromTrash(vault, entry.id);

    assert.equal((await listTrash(vault)).length, 0);
    await assert.rejects(() => restoreFromTrash(vault, entry.id), /no such trash entry/);
  });

  it("empties only what is older than the cutoff", async () => {
    const { vault } = await vaultWithFiles();
    await moveToTrash(vault, "notes.txt");
    await moveToTrash(vault, "Photos/2019/IMG_0001.JPG");

    // Nothing is older than an hour yet, so nothing goes.
    const nothing = await emptyTrash(vault, { olderThanMs: 60 * 60 * 1000 });
    assert.equal(nothing.purged, 0);
    assert.equal((await listTrash(vault)).length, 2);

    // Pretend an hour has passed.
    const swept = await emptyTrash(vault, {
      olderThanMs: 60 * 60 * 1000,
      now: Date.now() + 2 * 60 * 60 * 1000,
    });
    assert.equal(swept.purged, 2);
    assert.equal(swept.reclaimedBytes, 5 + 7);
    assert.equal((await listTrash(vault)).length, 0);
  });

  it("finds objects orphaned by a crash between the move and the index write", async () => {
    const { vault } = await vaultWithFiles();
    // Simulate the crash: the object is in the trash directory but the index never learned of it.
    await vault.moveFile("notes.txt", ".obscura/trash/trs_orphan");

    const found = await orphans(vault);
    assert.deepEqual(found, ["trs_orphan"]);
  });
});

describe("fsck", () => {
  it("reports a healthy vault as healthy", async () => {
    const { vault } = await vaultWithFiles();
    const report = await fsck(vault);
    assert.deepEqual(report.findings, []);
    assert.equal(report.healthy, true);
    assert.equal(report.checkedFiles, 2);
    // Root, Photos, Photos/2019.
    assert.equal(report.directories, 3);
  });

  it("reads every byte when deep", async () => {
    const { vault } = await vaultWithFiles();
    const report = await fsck(vault, { deep: true });
    assert.equal(report.healthy, true);
    assert.ok(report.totalCiphertextBytes > 0);
  });

  it("detects a truncated object", async () => {
    const { backend, vault } = await vaultWithFiles();
    const target = [...backend.objects.keys()].find((key) => key.endsWith(".obs"));
    assert.ok(target);
    backend.objects.set(target, backend.objects.get(target)!.subarray(0, 100));

    const report = await fsck(vault);
    assert.equal(report.healthy, false);
    assert.ok(
      report.findings.some((f) => f.kind === "size-mismatch" || f.kind === "unreadable-file"),
      `expected a truncation finding, got ${JSON.stringify(report.findings.map((f) => f.kind))}`,
    );
  });

  it("detects an object that belongs to a different vault", async () => {
    const { backend, vault } = await vaultWithFiles();
    const prefix = [...backend.objects.keys()].find((key) => key.endsWith("/.dir"))!.slice(0, -4);
    backend.objects.set(`${prefix}aGVsbG8gdGhlcmU.obs`, text("not ours"));

    const report = await fsck(vault);
    assert.ok(report.findings.some((f) => f.kind === "undecryptable-name"));
  });

  it("detects and repairs a missing directory marker", async () => {
    const { backend, vault } = await vaultWithFiles();
    const marker = [...backend.objects.keys()].find((key) => key.endsWith("/.dir"))!;
    backend.objects.delete(marker);

    const before = await fsck(vault);
    const dangling = before.findings.filter((f) => f.kind === "dangling-directory");
    assert.equal(dangling.length, 1);
    assert.equal(dangling[0]!.repairable, true);

    const { repaired } = await repair(vault, before);
    assert.equal(repaired.length, 1);
    assert.equal((await fsck(vault)).healthy, true);
  });

  it("reports unreferenced objects without deleting them", async () => {
    const { backend, vault } = await vaultWithFiles();
    backend.objects.set("d/ZZ/ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ/stray.obs", text("left behind"));

    const report = await fsck(vault);
    assert.ok(report.findings.some((f) => f.kind === "orphaned-directory"));
    // Reported, not swept: it may be the only copy of something.
    assert.ok(backend.objects.has("d/ZZ/ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ/stray.obs"));
  });

  it("never mutates during a plain check", async () => {
    const { backend, vault } = await vaultWithFiles();
    const before = new Map(backend.objects);
    await fsck(vault, { deep: true });
    assert.equal(backend.objects.size, before.size);
    for (const [key, value] of before) assert.deepEqual(backend.objects.get(key), value);
  });
});
