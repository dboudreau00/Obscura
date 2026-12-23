import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ARGON2_MOBILE,
  DEFAULT_CHUNK_SIZE,
  FormatError,
  HEADER_LEN,
  IntegrityError,
  LockedError,
  MasterKey,
  MemoryBackend,
  UnlockError,
  Vault,
  buildHeader,
  ciphertextSizeOf,
  contentRange,
  createPasskeyWrap,
  createPasswordWrap,
  createRecoveryWrap,
  decryptChunk,
  encryptChunk,
  decryptContent,
  decryptName,
  directoryPath,
  encryptContent,
  encryptName,
  encryptStream,
  fromRecoveryCode,
  parseHeader,
  plaintextSizeOf,
  randomBytes,
  toRecoveryCode,
  unlockWithPasskey,
  unlockWithPassword,
  unlockWithRecovery,
} from "../src/index.ts";

const VAULT_ID = "vlt_test0000000000000000";
// Cheap Argon2 parameters — these tests exercise correctness, not cost.
const FAST_ARGON2 = { m: 1024, t: 1, p: 1 };

function key(): MasterKey {
  return MasterKey.generate();
}

describe("encoding", () => {
  it("round-trips recovery codes through Crockford Base32", () => {
    const secret = randomBytes(32);
    const code = toRecoveryCode(secret);
    assert.deepEqual(fromRecoveryCode(code, 32), secret);
  });

  it("tolerates the O/0 and I/L/1 confusions a user will make when typing", () => {
    const secret = randomBytes(32);
    const code = toRecoveryCode(secret);
    const mangled = code.toLowerCase().replace(/0/g, "O").replace(/1/g, "l");
    assert.deepEqual(fromRecoveryCode(mangled, 32), secret);
  });
});

describe("key wrapping", () => {
  it("round-trips a password wrap", () => {
    const mk = key();
    const wrap = createPasswordWrap(mk, VAULT_ID, "correct horse battery staple", {
      params: FAST_ARGON2,
    });
    const unlocked = unlockWithPassword(wrap, VAULT_ID, "correct horse battery staple");
    assert.deepEqual(unlocked.raw, mk.raw);
  });

  it("rejects the wrong password", () => {
    const wrap = createPasswordWrap(key(), VAULT_ID, "right", { params: FAST_ARGON2 });
    assert.throws(() => unlockWithPassword(wrap, VAULT_ID, "wrong"), UnlockError);
  });

  it("rejects a wrap lifted into a different vault", () => {
    const wrap = createPasswordWrap(key(), VAULT_ID, "pw", { params: FAST_ARGON2 });
    assert.throws(() => unlockWithPassword(wrap, "vlt_someoneelse", "pw"), UnlockError);
  });

  it("rejects a wrap whose type has been relabelled", () => {
    const wrap = createPasswordWrap(key(), VAULT_ID, "pw", { params: FAST_ARGON2 });
    const tampered = { ...wrap, type: "device" as const };
    assert.throws(() => unlockWithPassword(tampered, VAULT_ID, "pw"), UnlockError);
  });

  it("round-trips recovery and passkey wraps", () => {
    const mk = key();
    const { wrap, recoverySecret } = createRecoveryWrap(mk, VAULT_ID);
    assert.deepEqual(unlockWithRecovery(wrap, VAULT_ID, recoverySecret).raw, mk.raw);

    const prf = randomBytes(32);
    const pk = createPasskeyWrap(mk, VAULT_ID, prf, "cred_abc");
    assert.deepEqual(unlockWithPasskey(pk, VAULT_ID, prf).raw, mk.raw);
    assert.throws(() => unlockWithPasskey(pk, VAULT_ID, randomBytes(32)), UnlockError);
  });

  it("records Argon2 parameters per wrap so a phone-made vault opens on the web", () => {
    const wrap = createPasswordWrap(key(), VAULT_ID, "pw", { params: ARGON2_MOBILE });
    assert.equal(wrap.kdf.alg, "argon2id");
    if (wrap.kdf.alg === "argon2id") {
      assert.equal(wrap.kdf.m, ARGON2_MOBILE.m);
      assert.equal(wrap.kdf.t, ARGON2_MOBILE.t);
    }
  });

  it("zeroes key material on destroy and gives none of it out afterwards", () => {
    const mk = key();
    const held = [mk.encKey, mk.macKey, mk.filenameKey];
    mk.destroy();
    assert.equal(mk.destroyed, true);
    for (const bytes of held) assert.ok(bytes.every((byte) => byte === 0));
    // Zeros are a working key. The only safe answer is none at all.
    for (const read of [() => mk.encKey, () => mk.macKey, () => mk.filenameKey, () => mk.raw, () => mk.assertLive()]) {
      assert.throws(read, LockedError);
    }
  });

  it("calls a wrap that is not in the format damaged, not a wrong password", () => {
    const wrap = createPasswordWrap(key(), VAULT_ID, "pw", { params: FAST_ARGON2 });
    for (const broken of [
      { ...wrap, nonce: "!!" },
      { ...wrap, ciphertext: wrap.ciphertext.slice(0, 40) },
      { ...wrap, kdf: { ...wrap.kdf, salt: "AAAA" } },
    ]) {
      assert.throws(
        () => unlockWithPassword(broken as typeof wrap, VAULT_ID, "pw"),
        (error: unknown) => error instanceof FormatError && /damaged/.test(error.message),
      );
    }
  });
});

describe("content encryption", () => {
  const sizes = [
    ["empty", 0],
    ["one byte", 1],
    ["sub-chunk", 1000],
    ["exactly one chunk", DEFAULT_CHUNK_SIZE],
    ["one chunk plus one byte", DEFAULT_CHUNK_SIZE + 1],
    ["multi-chunk", DEFAULT_CHUNK_SIZE * 3 + 12345],
  ] as const;

  for (const [label, size] of sizes) {
    it(`round-trips ${label} (${size} bytes)`, () => {
      const mk = key();
      const plaintext = randomBytes(size);
      const ct = encryptContent(mk.encKey, VAULT_ID, plaintext);
      assert.equal(ct.length, ciphertextSizeOf(size), "ciphertext size must match the formula");
      assert.equal(plaintextSizeOf(ct.length), size, "size formula must be invertible");
      assert.deepEqual(decryptContent(mk.encKey, VAULT_ID, ct), plaintext);
    });
  }

  it("produces different ciphertext for identical plaintext (fresh per-file key)", () => {
    const mk = key();
    const pt = randomBytes(4096);
    assert.notDeepEqual(
      encryptContent(mk.encKey, VAULT_ID, pt),
      encryptContent(mk.encKey, VAULT_ID, pt),
    );
  });

  it("rejects a wrong key", () => {
    const ct = encryptContent(key().encKey, VAULT_ID, randomBytes(100));
    assert.throws(() => decryptContent(key().encKey, VAULT_ID, ct), IntegrityError);
  });

  it("rejects a file moved into a different vault", () => {
    const mk = key();
    const ct = encryptContent(mk.encKey, VAULT_ID, randomBytes(100));
    assert.throws(() => decryptContent(mk.encKey, "vlt_other", ct), IntegrityError);
  });

  it("detects a flipped bit anywhere in the ciphertext", () => {
    const mk = key();
    const ct = encryptContent(mk.encKey, VAULT_ID, randomBytes(5000));
    for (const offset of [0, 40, HEADER_LEN, HEADER_LEN + 100, ct.length - 1]) {
      const tampered = ct.slice();
      tampered[offset] ^= 0x01;
      assert.throws(
        () => decryptContent(mk.encKey, VAULT_ID, tampered),
        (err: unknown) => err instanceof Error,
        `tampering at offset ${offset} must be detected`,
      );
    }
  });

  it("detects truncation", () => {
    const mk = key();
    const ct = encryptContent(mk.encKey, VAULT_ID, randomBytes(DEFAULT_CHUNK_SIZE * 2));
    assert.throws(
      () => decryptContent(mk.encKey, VAULT_ID, ct.slice(0, ct.length - DEFAULT_CHUNK_SIZE)),
      IntegrityError,
    );
  });

  it("detects chunk reordering", () => {
    const mk = key();
    const { header } = buildHeader(mk.encKey, VAULT_ID, DEFAULT_CHUNK_SIZE * 2, DEFAULT_CHUNK_SIZE);
    const a = randomBytes(DEFAULT_CHUNK_SIZE);
    const chunk0 = decryptChunk(header, 0, encryptChunk(header, 0, a));
    assert.deepEqual(chunk0, a);
    // A chunk sealed at index 0 must not authenticate at index 1.
    assert.throws(() => decryptChunk(header, 1, encryptChunk(header, 0, a)), IntegrityError);
  });

  it("detects a chunk transplanted from another file", () => {
    const mk = key();
    const one = encryptContent(mk.encKey, VAULT_ID, randomBytes(DEFAULT_CHUNK_SIZE * 2));
    const two = encryptContent(mk.encKey, VAULT_ID, randomBytes(DEFAULT_CHUNK_SIZE * 2));
    const frankenstein = one.slice();
    frankenstein.set(
      two.subarray(HEADER_LEN, HEADER_LEN + DEFAULT_CHUNK_SIZE + 16),
      HEADER_LEN,
    );
    assert.throws(() => decryptContent(mk.encKey, VAULT_ID, frankenstein), IntegrityError);
  });

  it("refuses header flags it does not know", () => {
    // The flags are outside the header's authentication, so nothing else would notice them.
    const mk = key();
    const ct = encryptContent(mk.encKey, VAULT_ID, randomBytes(10));
    ct[11] = 1;
    assert.throws(() => decryptContent(mk.encKey, VAULT_ID, ct), FormatError);
  });

  it("answers a range past the end with nothing", () => {
    const header = { chunkSize: 1024, plaintextSize: 3000, chunkCount: 3 };
    for (const [start, length] of [[3000, 10], [9999, 1], [0, 0]] as const) {
      const range = contentRange(start, length, header);
      assert.ok(range.end < range.start && range.lastChunk < range.firstChunk, `${start}+${length}`);
    }
    // One that only runs over the end stops at the last chunk.
    assert.equal(contentRange(2900, 5000, header).lastChunk, 2);
  });

  it("streams to the same bytes as the one-shot encoder", () => {
    const mk = key();
    const pt = randomBytes(DEFAULT_CHUNK_SIZE * 2 + 777);
    const stream = encryptStream(mk.encKey, VAULT_ID, pt.length);
    const parts: Uint8Array[] = [stream.header];
    for (let i = 0; i < pt.length; i += 7777) {
      parts.push(...stream.update(pt.subarray(i, Math.min(i + 7777, pt.length))));
    }
    parts.push(...stream.finish());
    const joined = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const p of parts) {
      joined.set(p, offset);
      offset += p.length;
    }
    assert.equal(joined.length, ciphertextSizeOf(pt.length));
    assert.deepEqual(decryptContent(mk.encKey, VAULT_ID, joined), pt);
  });

  it("maps plaintext ranges onto ciphertext ranges for seeking", () => {
    const mk = key();
    const pt = randomBytes(DEFAULT_CHUNK_SIZE * 4 + 100);
    const ct = encryptContent(mk.encKey, VAULT_ID, pt);
    const header = parseHeader(mk.encKey, VAULT_ID, ct);

    const start = DEFAULT_CHUNK_SIZE + 500;
    const length = DEFAULT_CHUNK_SIZE;
    const range = contentRange(start, length, header);

    // Decrypt only the chunks the range touches, exactly as a Drive Range request would deliver.
    const slice = ct.subarray(range.start, range.end + 1);
    let offset = 0;
    const decrypted: Uint8Array[] = [];
    for (let i = range.firstChunk; i <= range.lastChunk; i++) {
      const remaining = header.plaintextSize - i * header.chunkSize;
      const take = Math.min(header.chunkSize, Math.max(0, remaining)) + 16;
      decrypted.push(decryptChunk(header, i, slice.subarray(offset, offset + take)));
      offset += take;
    }
    const joined = new Uint8Array(decrypted.reduce((n, p) => n + p.length, 0));
    let cursor = 0;
    for (const part of decrypted) {
      joined.set(part, cursor);
      cursor += part.length;
    }
    assert.deepEqual(
      joined.subarray(range.skip, range.skip + length),
      pt.subarray(start, start + length),
    );
  });
});

describe("filenames and paths", () => {
  it("is deterministic within a directory", () => {
    const mk = key();
    assert.equal(encryptName(mk, "dir1", "photo.jpg"), encryptName(mk, "dir1", "photo.jpg"));
  });

  it("differs across directories, so names cannot be correlated across the tree", () => {
    const mk = key();
    assert.notEqual(encryptName(mk, "dir1", "photo.jpg"), encryptName(mk, "dir2", "photo.jpg"));
  });

  it("round-trips including unicode", () => {
    const mk = key();
    for (const name of ["photo.jpg", "Ordner mit Umlauten äöü.txt", "写真.heic", "a".repeat(120)]) {
      assert.equal(decryptName(mk, "d", encryptName(mk, "d", name)), name);
    }
  });

  it("tags directories distinctly from files", () => {
    const mk = key();
    assert.ok(encryptName(mk, "d", "x", "directory").endsWith(".obsd"));
    assert.ok(encryptName(mk, "d", "x", "file").endsWith(".obs"));
  });

  it("rejects a name decrypted against the wrong directory", () => {
    const mk = key();
    assert.throws(() => decryptName(mk, "dir2", encryptName(mk, "dir1", "x.txt")), IntegrityError);
  });

  it("rejects path-traversal names", () => {
    const mk = key();
    for (const bad of ["..", ".", "a/b", "a\\b", ""]) {
      assert.throws(() => encryptName(mk, "d", bad));
    }
  });

  it("hashes directory IDs into a fanned-out path", () => {
    const mk = key();
    const path = directoryPath(mk.macKey, "");
    assert.match(path, /^d\/[A-Z2-7]{2}\/[A-Z2-7]{30}$/);
    assert.notEqual(path, directoryPath(mk.macKey, "other"));
  });
});

describe("vault", () => {
  it("creates, writes, reads, and lists", async () => {
    const backend = new MemoryBackend();
    const { vault, recoveryCode } = await Vault.create(backend, "hunter2", { argon2: FAST_ARGON2 });
    assert.equal(recoveryCode.length, 32);

    const photo = randomBytes(70000);
    await vault.writeFile("Photos/2026/beach.jpg", photo);
    await vault.writeFile("Photos/2026/notes.txt", new TextEncoder().encode("hello"));

    assert.deepEqual(await vault.readFile("Photos/2026/beach.jpg"), photo);
    assert.equal(await vault.sizeOf("Photos/2026/beach.jpg"), photo.length);

    const entries = await vault.list("Photos/2026");
    assert.deepEqual(entries.map((e) => e.name).sort(), ["beach.jpg", "notes.txt"]);
    assert.deepEqual(
      (await vault.list("")).map((e) => `${e.name}:${e.kind}`),
      ["Photos:directory"],
    );
  });

  it("leaks no plaintext name or content to the backend", async () => {
    const backend = new MemoryBackend();
    const { vault } = await Vault.create(backend, "hunter2", { argon2: FAST_ARGON2 });
    await vault.writeFile("Secret Folder/passport-scan.jpg", new TextEncoder().encode("SENSITIVE"));

    const allPaths = [...backend.objects.keys()].join("\n");
    for (const needle of ["Secret", "passport", "scan", ".jpg"]) {
      assert.ok(!allPaths.includes(needle), `backend path list leaked "${needle}"`);
    }
    const allBytes = [...backend.objects.values()]
      .map((b) => new TextDecoder("utf-8", { fatal: false }).decode(b))
      .join("");
    assert.ok(!allBytes.includes("SENSITIVE"), "backend object contents leaked plaintext");
  });

  it("re-opens with the password and with the recovery code", async () => {
    const backend = new MemoryBackend();
    const { vault, recoveryCode } = await Vault.create(backend, "hunter2", { argon2: FAST_ARGON2 });
    await vault.writeFile("a.txt", new TextEncoder().encode("payload"));

    const reopened = await Vault.unlockWithPassword(backend, "hunter2");
    assert.deepEqual(await reopened.readFile("a.txt"), new TextEncoder().encode("payload"));

    const viaRecovery = await Vault.unlockWithRecovery(backend, recoveryCode);
    assert.deepEqual(await viaRecovery.readFile("a.txt"), new TextEncoder().encode("payload"));

    await assert.rejects(() => Vault.unlockWithPassword(backend, "wrong"), UnlockError);
  });

  it("keeps the manifest free of secrets", async () => {
    const backend = new MemoryBackend();
    await Vault.create(backend, "hunter2", { argon2: FAST_ARGON2 });
    const manifest = new TextDecoder().decode(await backend.get("vault.obscura.json"));
    assert.ok(!manifest.includes("hunter2"));
    assert.ok(manifest.includes("OBSCURA-1"));
    // Two wraps: password and recovery. The spec requires both.
    assert.equal(JSON.parse(manifest).keyWraps.length, 2);
  });
});
