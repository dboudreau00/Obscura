/**
 * Opens the shared whole-vault fixture.
 *
 * The primitive vectors prove the two implementations agree on AES, Argon2, and name encryption.
 * They say nothing about whether the two agree on how a *vault* is assembled — directory markers,
 * pointer objects, path hashing, the manifest. That layer is where a divergence is silent: the
 * phone writes a vault the browser cannot list, and nobody finds out until someone's photos are
 * already in it.
 *
 * The Kotlin suite reads this same file and asserts the same things
 * (android/core-crypto/src/test/kotlin/.../VaultFixtureTest.kt). If the two ever disagree, one of
 * them fails here rather than in a user's hands.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { MemoryBackend, Vault, fromHex, toHex } from "../src/index.ts";

interface VaultFixture {
  password: string;
  vaultId: string;
  chunkSize: number;
  objects: Record<string, string>;
  expected: {
    listings: Record<string, { name: string; kind: string }[]>;
    files: Record<string, string>;
    ranges: { path: string; start: number; length: number; hex: string }[];
  };
}

const fixture = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "vectors", "vault.json"),
    "utf8",
  ),
) as VaultFixture;

function loadedBackend(): MemoryBackend {
  const backend = new MemoryBackend();
  for (const [path, hex] of Object.entries(fixture.objects)) {
    backend.objects.set(path, fromHex(hex));
  }
  return backend;
}

describe("whole-vault fixture", () => {
  it("unlocks with the fixture password", async () => {
    const vault = await Vault.unlockWithPassword(loadedBackend(), fixture.password);
    assert.equal(vault.vaultId, fixture.vaultId);
    assert.equal(vault.chunkSize, fixture.chunkSize);
  });

  it("refuses the wrong password", async () => {
    await assert.rejects(() => Vault.unlockWithPassword(loadedBackend(), "wrong"));
  });

  it("lists every directory exactly as recorded", async () => {
    const vault = await Vault.unlockWithPassword(loadedBackend(), fixture.password);
    for (const [path, expected] of Object.entries(fixture.expected.listings)) {
      const entries = await vault.list(path);
      assert.deepEqual(
        entries.map((entry) => ({ name: entry.name, kind: entry.kind })),
        expected,
        `listing of "${path}"`,
      );
    }
  });

  it("decrypts every file to the recorded bytes", async () => {
    const vault = await Vault.unlockWithPassword(loadedBackend(), fixture.password);
    for (const [path, hex] of Object.entries(fixture.expected.files)) {
      assert.equal(toHex(await vault.readFile(path)), hex, `contents of ${path}`);
      assert.equal(await vault.sizeOf(path), hex.length / 2, `size of ${path}`);
    }
  });

  it("reports existence without downloading", async () => {
    const vault = await Vault.unlockWithPassword(loadedBackend(), fixture.password);
    assert.equal(await vault.exists("readme.txt"), true);
    assert.equal(await vault.exists("Photos/2019/IMG_0001.JPG"), true);
    assert.equal(await vault.exists("nope.txt"), false);
    // Parent directory absent — false, not a throw.
    assert.equal(await vault.exists("No/Such/Folder/file.txt"), false);
  });

  it("maps plaintext ranges onto the same ciphertext bytes the fixture records", async () => {
    const vault = await Vault.unlockWithPassword(loadedBackend(), fixture.password);
    for (const range of fixture.expected.ranges) {
      const full = await vault.readFile(range.path);
      const slice = full.subarray(range.start, range.start + range.length);
      assert.equal(
        toHex(slice),
        range.hex,
        `range ${range.start}+${range.length} of ${range.path}`,
      );
    }
  });

  it("round-trips a new file written into the fixture vault", async () => {
    // Proves the fixture is a live vault and not just a decodable blob: a writer must be able to
    // extend it without disturbing what is already there.
    const backend = loadedBackend();
    const vault = await Vault.unlockWithPassword(backend, fixture.password);
    await vault.writeFile("Photos/2019/new.txt", new TextEncoder().encode("added later"));

    const reopened = await Vault.unlockWithPassword(backend, fixture.password);
    assert.equal(new TextDecoder().decode(await reopened.readFile("Photos/2019/new.txt")), "added later");
    assert.deepEqual(
      (await reopened.list("Photos/2019")).map((entry) => entry.name),
      ["IMG_0001.JPG", "new.txt", "写真.heic"],
    );
  });
});
