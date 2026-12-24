/**
 * Regressions for the findings of the 2026-08-17 security pass.
 *
 * Each of these passed review by inspection before it was written — the code looked right, and the
 * bug was in what the code did *not* do. They are here so the next change that looks right has to
 * prove it.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ARGON2_EXPORT,
  ARGON2_MOBILE,
  FormatError,
  MemoryBackend,
  ObscuraError,
  Vault,
  chunkCountFor,
  createKeyBackup,
  encryptName,
  fsck,
  maxNameBytes,
  openKeyBackup,
  parseKeyBackup,
  parseManifest,
  utf8,
} from "../src/index.ts";

const FAST_ARGON2 = { m: 1024, t: 1, p: 1 };

async function freshVault() {
  const backend = new MemoryBackend();
  const created = await Vault.create(backend, "pw", { argon2: FAST_ARGON2 });
  return { backend, vault: created.vault, recoveryCode: created.recoveryCode };
}

function manifestJson(manifest: unknown): Uint8Array {
  return utf8(JSON.stringify(manifest));
}

describe("names that cannot round-trip are refused, not silently hidden", () => {
  it("stores a name at exactly the limit and lists it back", async () => {
    const { vault } = await freshVault();
    const name = "a".repeat(maxNameBytes("file") - 4) + ".jpg";

    await vault.writeFile(name, new Uint8Array([1, 2, 3]));

    // The whole point: written *and* enumerable. The old shortening path satisfied only the first
    // half, which is what made the loss silent.
    const listed = await vault.list("");
    assert.ok(listed.some((entry) => entry.name === name), "the file should appear in list()");
    assert.deepEqual(await vault.readFile(name), new Uint8Array([1, 2, 3]));
  });

  it("refuses one byte over, rather than writing an object no listing can find", async () => {
    const { vault } = await freshVault();
    const name = "a".repeat(maxNameBytes("file") + 1);

    await assert.rejects(
      () => vault.writeFile(name, new Uint8Array([1])),
      (error: unknown) => error instanceof FormatError && /name is too long/.test((error as Error).message),
    );
  });

  it("applies a tighter limit to directories, whose suffix is one byte longer", () => {
    assert.equal(maxNameBytes("directory"), maxNameBytes("file") - 1);
  });

  it("counts bytes, not characters, so a multi-byte name cannot slip past", async () => {
    const { vault } = await freshVault();
    // Each of these is 3 UTF-8 bytes, so a name well under the limit in characters is over it in
    // bytes — the check has to be on the encoded length.
    const name = "写".repeat(maxNameBytes("file"));
    await assert.rejects(() => vault.writeFile(name, new Uint8Array([1])), FormatError);
  });

  it("refuses a decrypted name carrying a path separator", async () => {
    const { vault } = await freshVault();
    // Forged the only way it can be: by holding the key. That is exactly the shared-vault case —
    // a second person with the password, running a client that does not bound what it writes.
    assert.throws(
      () => encryptName(vault.masterKey, "", "../../etc/passwd"),
      (error: unknown) => error instanceof FormatError && /cannot be used as a name/.test((error as Error).message),
    );
    assert.throws(() => encryptName(vault.masterKey, "", "with\u0000nul"), FormatError);
  });
});

describe("Argon2 cost from an untrusted file is bounded", () => {
  it("accepts every profile the format legitimately writes", async () => {
    const { backend } = await freshVault();
    const manifest = JSON.parse(new TextDecoder().decode(await backend.get("vault.obscura.json")));

    for (const profile of [ARGON2_MOBILE, ARGON2_EXPORT, FAST_ARGON2, { m: 65536, t: 3, p: 1 }]) {
      const candidate = structuredClone(manifest);
      Object.assign(candidate.keyWraps[0].kdf, profile);
      assert.doesNotThrow(() => parseManifest(manifestJson(candidate)), `${JSON.stringify(profile)}`);
    }
  });

  it("rejects a memory cost that would make every unlock attempt exhaust the device", async () => {
    const { backend } = await freshVault();
    const manifest = JSON.parse(new TextDecoder().decode(await backend.get("vault.obscura.json")));

    // 4 GiB. Anyone who can write to the storage folder could install this, and the owner's phone
    // is killed on every unlock from then on — a permanent lockout, written by an attacker who
    // never learned the password.
    const candidate = structuredClone(manifest);
    candidate.keyWraps[0].kdf.m = 4194304;
    assert.throws(
      () => parseManifest(manifestJson(candidate)),
      (error: unknown) => error instanceof FormatError && /out-of-range Argon2 memory/.test((error as Error).message),
    );
  });

  it("rejects degenerate and non-integer parameters", async () => {
    const { backend } = await freshVault();
    const manifest = JSON.parse(new TextDecoder().decode(await backend.get("vault.obscura.json")));

    for (const kdf of [{ m: 0 }, { m: -1 }, { t: 0 }, { t: 100000 }, { p: 0 }, { p: 64 }, { m: 1.5 }]) {
      const candidate = structuredClone(manifest);
      Object.assign(candidate.keyWraps[0].kdf, kdf);
      assert.throws(() => parseManifest(manifestJson(candidate)), FormatError, JSON.stringify(kdf));
    }
  });

  it("leaves non-Argon2 wraps alone — a recovery wrap has no cost parameters to check", async () => {
    const { backend } = await freshVault();
    const manifest = JSON.parse(new TextDecoder().decode(await backend.get("vault.obscura.json")));
    assert.equal(manifest.keyWraps[1].kdf.alg, "hkdf-sha256");
    assert.doesNotThrow(() => parseManifest(manifestJson(manifest)));
  });

  it("bounds a sealed key backup too — the file people are told to open", async () => {
    const { vault } = await freshVault();
    const backup = JSON.parse(
      createKeyBackup(vault.manifest, { passphrase: "seal-me", argon2: FAST_ARGON2 }),
    );
    backup.sealed.kdf.m = 4194304;

    assert.throws(() => parseKeyBackup(JSON.stringify(backup)), ObscuraError);
    assert.throws(() => openKeyBackup(backup, { passphrase: "seal-me" }), ObscuraError);
  });
});

describe("an unsealed key backup is validated like any other manifest", () => {
  it("refuses one whose manifest would not survive parseManifest", async () => {
    const { vault } = await freshVault();
    const backup = JSON.parse(createKeyBackup(vault.manifest));
    assert.ok(backup.manifest, "this fixture must be the unsealed shape");

    // The unsealed path used to hand this straight back while the sealed path validated what it
    // decrypted — the weaker file getting the weaker checking.
    backup.manifest.content.chunkSize = 0;
    assert.throws(() => parseKeyBackup(JSON.stringify(backup)), ObscuraError);
    assert.throws(() => openKeyBackup(backup), ObscuraError);
  });

  it("still opens a well-formed unsealed backup, so old disaster copies keep working", async () => {
    const { vault } = await freshVault();
    const backup = parseKeyBackup(createKeyBackup(vault.manifest));
    assert.equal(openKeyBackup(backup).vaultId, vault.vaultId);
  });
});

describe("chunk indices cannot outrun the nonce counter", () => {
  it("refuses a file needing more chunks than a uint32 can address", () => {
    // Past 2^32 the index wraps and two chunks share a key *and* a nonce — the one failure AES-GCM
    // does not survive. Unreachable at the 256 KiB default; a 4 TB file at the 1 KiB minimum gets
    // there.
    assert.throws(() => chunkCountFor(2 ** 42, 1), FormatError);
    assert.equal(chunkCountFor(2 ** 42, 262144), 2 ** 42 / 262144);
  });
});

describe("fsck names what an earlier build left unreachable", () => {
  it("reports a hashed-alias object as a lost file rather than as debris", async () => {
    const { backend, vault } = await freshVault();
    await vault.writeFile("visible.txt", new Uint8Array([1]));

    // Exactly what the withdrawn §7.3 shortening used to write: a real file under an alias no
    // listing recognises.
    const [anyObject] = (await backend.list("d/")).filter((p) => p.endsWith(".obs"));
    const dir = (anyObject as string).slice(0, (anyObject as string).lastIndexOf("/"));
    await backend.put(`${dir}/ABCDEFGHIJKLMNOPQRSTUVWXYZ234567.obs.s`, new Uint8Array(120));

    const report = await fsck(vault);
    const finding = report.findings.find((f) => f.kind === "unreachable-long-name");
    assert.ok(finding, "fsck should single this out");
    assert.match(finding.detail, /export will silently leave it out/);
  });
});
