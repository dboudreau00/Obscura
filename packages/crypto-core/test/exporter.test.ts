import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ARGON2_DEFAULT,
  ARGON2_EXPORT,
  MemoryBackend,
  Vault,
  ZipReader,
  ZipWriter,
  bytesSource,
  createKeyBackup,
  crc32,
  exportVault,
  fromB64u,
  keyBackupIsSealed,
  openKeyBackup,
  parseKeyBackup,
  phraseToSecret,
  sanitiseEntryName,
  secretToPhrase,
  toB64u,
  utf8,
  type ExportableVault,
} from "../src/index.ts";

/** Collects sink chunks into one archive. */
function collector() {
  const chunks: Uint8Array[] = [];
  return {
    chunks,
    sink: (chunk: Uint8Array) => {
      chunks.push(chunk.slice());
    },
    bytes(): Uint8Array {
      let total = 0;
      for (const chunk of chunks) total += chunk.length;
      const out = new Uint8Array(total);
      let at = 0;
      for (const chunk of chunks) {
        out.set(chunk, at);
        at += chunk.length;
      }
      return out;
    },
  };
}

async function readBack(bytes: Uint8Array) {
  const reader = await ZipReader.open(bytesSource(bytes));
  const files = new Map<string, Uint8Array>();
  for (const entry of reader.entries) {
    if (entry.isDirectory) continue;
    files.set(entry.name, await reader.readEntry(entry));
  }
  return { reader, files };
}

describe("zip writer", () => {
  it("writes an archive its own reader accepts", async () => {
    const out = collector();
    const writer = new ZipWriter(out.sink);
    await writer.add("hello.txt", utf8("hello"));
    await writer.add("nested/deep/file.bin", Uint8Array.from([0, 1, 2, 250, 255]));
    await writer.addDirectory("empty");
    const size = await writer.finish();

    assert.equal(size, out.bytes().length);
    const { reader, files } = await readBack(out.bytes());
    assert.equal(reader.entries.length, 3);
    assert.deepEqual(files.get("hello.txt"), utf8("hello"));
    assert.deepEqual(files.get("nested/deep/file.bin"), Uint8Array.from([0, 1, 2, 250, 255]));
    assert.ok(reader.entries.find((entry) => entry.name === "empty/")?.isDirectory);
  });

  it("records a CRC the reader verifies", async () => {
    const out = collector();
    const writer = new ZipWriter(out.sink);
    const payload = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7) & 0xff);
    await writer.add("payload.bin", payload);
    await writer.finish();

    const { reader } = await readBack(out.bytes());
    assert.equal(reader.entries[0]?.crc32, crc32(payload));

    // Corrupt one byte of the payload and the reader must reject it. Without this, a store-method
    // archive would silently hand back damaged bytes — the export is a last resort, so it has to
    // notice.
    const bytes = out.bytes();
    const at = bytes.indexOf(payload[10] as number, 40);
    bytes[at] = (bytes[at] as number) ^ 0xff;
    const damaged = await ZipReader.open(bytesSource(bytes));
    await assert.rejects(() => damaged.readEntry(damaged.entries[0] as never));
  });

  it("keeps non-ASCII names intact", async () => {
    const out = collector();
    const writer = new ZipWriter(out.sink);
    await writer.add("写真/Ordner äöü/naïve.txt", utf8("ok"));
    await writer.finish();

    const { files } = await readBack(out.bytes());
    assert.deepEqual([...files.keys()], ["写真/Ordner äöü/naïve.txt"]);
  });

  it("refuses to emit a traversal path", () => {
    assert.equal(sanitiseEntryName("../../etc/passwd"), "etc/passwd");
    assert.equal(sanitiseEntryName("/absolute/path"), "absolute/path");
    assert.equal(sanitiseEntryName("a\\b\\c.txt"), "a/b/c.txt");
    assert.equal(sanitiseEntryName("dir/"), "dir/");
    assert.throws(() => sanitiseEntryName("../.."));
  });

  it("switches to ZIP64 past 65535 entries", async () => {
    // A photo library crosses this line routinely, and the failure mode without ZIP64 is not an
    // error — it is an archive whose central directory silently claims to hold 0 files.
    const out = collector();
    const writer = new ZipWriter(out.sink);
    const count = 65_600;
    for (let i = 0; i < count; i++) await writer.add(`f/${i}.txt`, utf8(String(i)));
    await writer.finish();

    const reader = await ZipReader.open(bytesSource(out.bytes()));
    assert.equal(reader.entries.length, count);
    assert.equal(reader.entries[65_599]?.name, "f/65599.txt");
    assert.deepEqual(await reader.readEntry(reader.entries[65_599] as never), utf8("65599"));
  });

  it("refuses a duplicate entry and refuses to be reused", async () => {
    const out = collector();
    const writer = new ZipWriter(out.sink);
    await writer.add("a.txt", utf8("one"));
    await assert.rejects(() => writer.add("a.txt", utf8("two")));
    await writer.finish();
    await assert.rejects(() => writer.add("b.txt", utf8("three")));
    await assert.rejects(() => writer.finish());
  });
});

describe("vault export", () => {
  async function seededVault() {
    const backend = new MemoryBackend();
    const created = await Vault.create(backend, "correct horse battery staple", {
      argon2: { m: 1024, t: 1, p: 1 },
    });
    const vault = created.vault;
    await vault.writeFile("notes.txt", utf8("top level"));
    await vault.mkdirp("holiday/2019");
    await vault.writeFile("holiday/2019/beach.jpg", Uint8Array.from({ length: 300 }, (_, i) => i & 0xff));
    await vault.writeFile("holiday/readme.md", utf8("# trip"));
    // Vault bookkeeping: the trash lives here, and an export must not leak deleted files.
    await vault.mkdirp(".obscura/trash");
    await vault.writeFile(".obscura/trash/deleted-thing", utf8("the user deleted this"));
    return { vault, created };
  }

  it("writes every file, decrypted, into an archive", async () => {
    const { vault } = await seededVault();
    const out = collector();
    const summary = await exportVault(vault as unknown as ExportableVault, out.sink);

    const { files } = await readBack(out.bytes());
    assert.deepEqual(
      [...files.keys()].sort(),
      ["holiday/2019/beach.jpg", "holiday/readme.md", "notes.txt"],
    );
    assert.deepEqual(files.get("notes.txt"), utf8("top level"));
    assert.equal(summary.files, 3);
    assert.equal(summary.directories, 2);
    assert.equal(summary.bytes, 9 + 300 + 6);
    assert.equal(summary.failures.length, 0);
    assert.equal(summary.archiveBytes, out.bytes().length);
  });

  it("leaves the trash out of the archive", async () => {
    const { vault } = await seededVault();
    const out = collector();
    await exportVault(vault as unknown as ExportableVault, out.sink);
    const { files } = await readBack(out.bytes());
    assert.ok(![...files.keys()].some((name) => name.startsWith(".obscura")));
  });

  it("can export one folder, under a prefix", async () => {
    const { vault } = await seededVault();
    const out = collector();
    const summary = await exportVault(vault as unknown as ExportableVault, out.sink, {
      root: "holiday",
      archivePrefix: "obscura-export",
    });

    // Archive paths stay vault-relative rather than being re-rooted at the exported folder: that
    // way a partial export can be dropped back into a vault without anyone having to work out
    // where it came from, and it matches what a file manager does when you compress a folder.
    const { files } = await readBack(out.bytes());
    assert.deepEqual([...files.keys()].sort(), [
      "obscura-export/holiday/2019/beach.jpg",
      "obscura-export/holiday/readme.md",
    ]);
    assert.equal(summary.files, 2);
  });

  it("reports unreadable files instead of abandoning the export", async () => {
    // The scenario this exists for: a partially corrupted vault. Stopping at the first bad file
    // would mean the one thing that is broken also costs the user everything that is not.
    const { vault } = await seededVault();
    const broken: ExportableVault = {
      listDetailed: (path) => vault.listDetailed(path),
      readStream: (path, sink) => vault.readStream(path, sink),
      readFile: async (path) => {
        if (path === "holiday/readme.md") throw new Error("chunk 0 failed authentication");
        return vault.readFile(path);
      },
    };

    const out = collector();
    const summary = await exportVault(broken, out.sink);
    assert.equal(summary.files, 2);
    assert.deepEqual(summary.failures, [
      { path: "holiday/readme.md", reason: "chunk 0 failed authentication" },
    ]);

    const { files } = await readBack(out.bytes());
    assert.equal(files.size, 2);
  });

  it("reports progress per file", async () => {
    const { vault } = await seededVault();
    const seen: string[] = [];
    await exportVault(vault as unknown as ExportableVault, collector().sink, {
      onProgress: (progress) => seen.push(progress.path),
    });
    assert.deepEqual(seen, ["holiday/2019/beach.jpg", "holiday/readme.md", "notes.txt"]);
  });

  it("stops when cancelled", async () => {
    const { vault } = await seededVault();
    const signal = { aborted: false };
    await assert.rejects(
      () =>
        exportVault(vault as unknown as ExportableVault, collector().sink, {
          signal,
          onProgress: () => {
            signal.aborted = true;
          },
        }),
      /cancelled/,
    );
  });
});

describe("key backup", () => {
  it("round-trips the manifest and nothing else", async () => {
    const backend = new MemoryBackend();
    const created = await Vault.create(backend, "correct horse battery staple", {
      argon2: { m: 1024, t: 1, p: 1 },
    });

    const text = createKeyBackup(created.manifest);
    const parsed = parseKeyBackup(text);
    assert.deepEqual(parsed.manifest, created.manifest);
    assert.equal(parsed.vaultId, created.manifest.vaultId);
    assert.ok(parsed.readme.join(" ").length > 200);

    // The point of the file is that it holds no readable key. The wrapped ciphertext is expected;
    // the raw master key is not, and this is the assertion that would fail if someone ever "helpfully"
    // added it.
    const raw = Buffer.from(created.vault.masterKey.raw).toString("base64");
    assert.ok(!text.includes(raw));
    assert.ok(!text.toLowerCase().includes("correct horse"));
  });

  it("restores a vault whose manifest was destroyed", async () => {
    // The failure this exists for: the ciphertext is all still there, but the one small JSON object
    // that says how to unwrap the key is gone. Without a backup that vault is unrecoverable, with
    // every byte of the data intact and unreadable forever.
    const backend = new MemoryBackend();
    const created = await Vault.create(backend, "correct horse battery staple", {
      argon2: { m: 1024, t: 1, p: 1 },
    });
    await created.vault.writeFile("photo.jpg", utf8("pretend this is a photo"));
    const backup = createKeyBackup(created.manifest);
    created.vault.lock();

    await backend.delete("vault.obscura.json");
    await assert.rejects(() => Vault.unlockWithPassword(backend, "correct horse battery staple"));

    await backend.put("vault.obscura.json", utf8(JSON.stringify(parseKeyBackup(backup).manifest)));
    const reopened = await Vault.unlockWithPassword(backend, "correct horse battery staple");
    assert.deepEqual(await reopened.readFile("photo.jpg"), utf8("pretend this is a photo"));
  });

  it("seals the manifest under a passphrase, so a stolen file has nothing to attack directly", async () => {
    const backend = new MemoryBackend();
    const created = await Vault.create(backend, "correct horse battery staple", {
      argon2: { m: 1024, t: 1, p: 1 },
    });

    // Test cost. Production uses ARGON2_EXPORT (512 MiB); running that here would add minutes.
    const text = createKeyBackup(created.manifest, {
      passphrase: "a different passphrase entirely",
      argon2: { m: 1024, t: 1, p: 1 },
    });

    // The point of sealing: none of the wrapped key material appears in the file at all.
    const wrap = created.manifest.keyWraps[0] as { ciphertext: string; kdf: { salt: string } };
    assert.ok(!text.includes(wrap.ciphertext));
    assert.ok(!text.includes(wrap.kdf.salt));
    assert.ok(!text.includes(created.manifest.keyWraps[1]?.ciphertext as string));

    const parsed = parseKeyBackup(text);
    assert.equal(parsed.version, 2);
    assert.ok(keyBackupIsSealed(parsed));
    assert.equal(parsed.manifest, undefined);
    assert.equal(parsed.sealed?.protection, "password");

    const opened = openKeyBackup(parsed, { passphrase: "a different passphrase entirely" });
    assert.deepEqual(opened, created.manifest);
  });

  it("seals under the recovery secret, where there is no password to guess", async () => {
    const backend = new MemoryBackend();
    const created = await Vault.create(backend, "correct horse battery staple", {
      argon2: { m: 1024, t: 1, p: 1 },
    });

    const text = createKeyBackup(created.manifest, { recoverySecret: created.recoveryCode });
    const parsed = parseKeyBackup(text);
    assert.equal(parsed.sealed?.protection, "phrase");
    assert.equal(parsed.sealed?.kdf.alg, "hkdf-sha256");

    // The phrase the user wrote down is the credential, via the same 32 bytes.
    const phrase = secretToPhrase(created.recoveryCode);
    const opened = openKeyBackup(parsed, { recoverySecret: phraseToSecret(phrase) });
    assert.deepEqual(opened, created.manifest);
  });

  it("tells a wrong passphrase and a damaged file apart from nothing", async () => {
    // Deliberately indistinguishable. Distinguishing them would hand an attacker a free oracle on
    // a file they are already attacking offline.
    const backend = new MemoryBackend();
    const created = await Vault.create(backend, "pw", { argon2: { m: 1024, t: 1, p: 1 } });
    const text = createKeyBackup(created.manifest, {
      passphrase: "seal me",
      argon2: { m: 1024, t: 1, p: 1 },
    });
    const parsed = parseKeyBackup(text);

    const wrongPassphrase = () => openKeyBackup(parsed, { passphrase: "not it" });
    assert.throws(wrongPassphrase, /did not open the key backup/);

    const damaged = parseKeyBackup(text);
    const bytes = fromB64u(damaged.sealed!.ciphertext);
    bytes[10]! ^= 0xff;
    damaged.sealed!.ciphertext = toB64u(bytes);
    assert.throws(() => openKeyBackup(damaged, { passphrase: "seal me" }), /did not open the key backup/);
  });

  it("refuses a backup re-labelled as another vault", async () => {
    // The vault id is bound in as AAD, so a sealed backup cannot be passed off as a different
    // vault's — which would otherwise be a way to feed someone a manifest they would then unlock.
    const backend = new MemoryBackend();
    const created = await Vault.create(backend, "pw", { argon2: { m: 1024, t: 1, p: 1 } });
    const parsed = parseKeyBackup(
      createKeyBackup(created.manifest, { passphrase: "seal me", argon2: { m: 1024, t: 1, p: 1 } }),
    );
    parsed.vaultId = "vlt_somebody_elses";
    assert.throws(() => openKeyBackup(parsed, { passphrase: "seal me" }), /did not open/);
  });

  it("still reads an unsealed v1 backup", () => {
    // Somebody's disaster backup must not stop working because the format learned to protect
    // itself. This is the exact shape createKeyBackup emitted before sealing existed.
    const legacy = JSON.stringify({
      format: "obscura-key-backup",
      version: 1,
      exportedAt: "2026-01-01T00:00:00.000Z",
      vaultId: "vlt_legacy",
      manifest: {
        format: "OBSCURA-1",
        version: 1,
        vaultId: "vlt_legacy",
        createdAt: "2026-01-01T00:00:00.000Z",
        content: { chunkSize: 262144 },
        keyWraps: [
          {
            id: "wrp_x",
            type: "password",
            label: "Password",
            kdf: { alg: "argon2id", m: 65536, t: 3, p: 1, salt: "AAAA" },
            nonce: "AAAA",
            ciphertext: "AAAA",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
      readme: ["legacy"],
    });
    const parsed = parseKeyBackup(legacy);
    assert.equal(keyBackupIsSealed(parsed), false);
    assert.equal(openKeyBackup(parsed).vaultId, "vlt_legacy");
  });

  it("uses an export profile far above the interactive one", () => {
    // The whole answer to "rate limit the key file" is that you cannot — so the cost per guess has
    // to carry it. This asserts the gap is real rather than a comment claiming it is.
    assert.ok(ARGON2_EXPORT.m >= ARGON2_DEFAULT.m * 8, "export memory cost should dwarf the vault's");
    assert.ok(ARGON2_EXPORT.t >= ARGON2_DEFAULT.t);
    // Parallelism stays at 1: raising it lets an attacker with many cores win some of it back.
    assert.equal(ARGON2_EXPORT.p, 1);
  });

  it("rejects files that are not key backups", () => {
    assert.throws(() => parseKeyBackup("not json"), /not valid JSON/);
    assert.throws(() => parseKeyBackup("null"), /not a key backup/);
    assert.throws(() => parseKeyBackup(JSON.stringify({ format: "something-else" })), /not an Obscura/);
    assert.throws(
      () => parseKeyBackup(JSON.stringify({ format: "obscura-key-backup", version: 99 })),
      /not supported/,
    );
    assert.throws(
      () =>
        parseKeyBackup(
          JSON.stringify({ format: "obscura-key-backup", version: 1, manifest: { format: "OBSCURA-1", keyWraps: [] } }),
        ),
      /no unlock methods/,
    );
  });
});
