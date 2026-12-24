/**
 * Files that go through the vault piece by piece: the same bytes as before, no more memory than a window,
 * and nothing stored when anything goes wrong half way.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it, mock } from "node:test";

import {
  FormatError,
  IntegrityError,
  LockedError,
  MasterKey,
  MemoryBackend,
  NotFoundError,
  Vault,
  ZipReader,
  blobStream,
  buildHeader,
  bytesSource,
  ciphertextSizeOf,
  decryptContent,
  emptyCheckpoint,
  encryptContent,
  exportVault,
  fromHex,
  fsck,
  importArchive,
  moveObject,
  openContent,
  openStream,
  randomBytes,
  sealChunks,
  sealContent,
  toHex,
  type ByteStream,
  type StorageBackend,
} from "../src/index.ts";
import { FAST_ARGON2, SlowBackend, readableWithZeroKey, text } from "./helpers.ts";
import { buildZip } from "./zip-fixture.ts";

const MB = 1024 * 1024;

const vectors = JSON.parse(readFileSync(new URL("../vectors/content.json", import.meta.url), "utf8")) as {
  masterKeyHex: string;
  vaultId: string;
  chunkSize: number;
  fixed: { fileKeyHex: string; nonceSeedHex: string; headerNonceHex: string };
  cases: Array<{ name: string; plaintextHex: string; headerHex: string; ciphertextHex: string }>;
};

/** Take WebCrypto away, as on a page served over plain HTTP. */
function withoutWebCrypto(): void {
  Object.defineProperty(globalThis.crypto, "subtle", { value: undefined, configurable: true });
}
afterEach(() => {
  delete (globalThis.crypto as { subtle?: unknown }).subtle; // uncovers the real one again
});

async function collect(source: ByteStream): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const part of source) parts.push(part.slice());
  return new Uint8Array(Buffer.concat(parts));
}

function* pieces(data: Uint8Array, size: number): Generator<Uint8Array> {
  for (let at = 0; at < data.length; at += size) yield data.subarray(at, at + size);
}

describe("both ciphers give the bytes the vectors pin", () => {
  for (const [label, prepare] of [["WebCrypto", () => {}], ["the JavaScript fallback", withoutWebCrypto]] as const) {
    it(label, async () => {
      prepare();
      const { encKey } = MasterKey.fromRaw(fromHex(vectors.masterKeyHex));
      const fixed = {
        fileKey: fromHex(vectors.fixed.fileKeyHex),
        nonceSeed: fromHex(vectors.fixed.nonceSeedHex),
        headerNonce: fromHex(vectors.fixed.headerNonceHex),
      };
      for (const { name, plaintextHex, headerHex, ciphertextHex } of vectors.cases) {
        const plaintext = fromHex(plaintextHex);
        const { bytes, header } = buildHeader(encKey, vectors.vaultId, plaintext.length, vectors.chunkSize, fixed);
        for (const size of [1, 50, 128, 129, 10_000]) {
          const sealed = toHex(await collect(sealChunks(header, pieces(plaintext, size))));
          assert.equal(headerHex + sealed, ciphertextHex, `${name}, fed ${size} bytes at a time`);
        }
        assert.equal(toHex(bytes), headerHex, name);
        const stored = fromHex(ciphertextHex);
        assert.equal(toHex(await openContent(encKey, vectors.vaultId, stored)), plaintextHex, name);
      }
    });
  }

  it("and read what the other one wrote, at every boundary", async () => {
    const { encKey } = MasterKey.generate();
    for (const size of [0, 1, 262143, 262144, 262145, 4 * MB - 1, 4 * MB, 4 * MB + 1, 9 * MB + 5]) {
      const plaintext = randomBytes(size);
      const sealed = await sealContent(encKey, "vlt", plaintext);
      assert.equal(sealed.length, ciphertextSizeOf(size));
      assert.deepEqual(decryptContent(encKey, "vlt", sealed), plaintext, `${size}: sealed by WebCrypto`);
      assert.deepEqual(await openContent(encKey, "vlt", encryptContent(encKey, "vlt", plaintext)), plaintext, `${size}: opened by WebCrypto`);
    }
  });
});

describe("opening an object piece by piece", () => {
  const { encKey } = MasterKey.generate();
  const open = (stored: Uint8Array) =>
    collect(openStream(encKey, "vlt", async (start, end) => stored.subarray(start, end + 1)));

  it("notices anything that was cut off, added, moved or changed", async () => {
    for (const size of [10, 5 * MB]) {
      const stored = encryptContent(encKey, "vlt", randomBytes(size));
      assert.equal((await open(stored)).length, size);
      const longer = new Uint8Array(stored.length + 1);
      longer.set(stored);
      const flipped = stored.slice();
      flipped[flipped.length - 1]! ^= 1;
      for (const [what, damaged] of [
        ["one byte short", stored.subarray(0, stored.length - 1)],
        ["cut at a chunk", stored.subarray(0, stored.length - Math.min(size, 262144) - 16)],
        ["one byte more", longer],
        ["last byte changed", flipped],
      ] as const) {
        await assert.rejects(() => open(damaged), IntegrityError, `${size}: ${what}`);
      }
    }
    const [a, b] = [encryptContent(encKey, "vlt", randomBytes(MB)), encryptContent(encKey, "vlt", randomBytes(MB))];
    const step = 262144 + 16;
    const swapped = a.slice();
    swapped.set(a.subarray(92, 92 + step), 92 + step);
    swapped.set(a.subarray(92 + step, 92 + 2 * step), 92);
    await assert.rejects(() => open(swapped), IntegrityError);
    const transplanted = a.slice();
    transplanted.set(b.subarray(92, 92 + step), 92);
    await assert.rejects(() => open(transplanted), IntegrityError);
  });

  it("copes with chunks larger than a window", async () => {
    const plaintext = randomBytes(13 * MB);
    const stored = encryptContent(encKey, "vlt", plaintext, 5 * MB);
    assert.deepEqual(await open(stored), plaintext);
  });
});

/** Memory storage that takes and gives streams, and keeps what an aborted one had sent. */
class StreamingMemory extends MemoryBackend {
  sent: Uint8Array[] = [];
  largestRead = 0;
  beforeFirst: (() => void) | null = null;
  onReceived: ((bytes: number, size: number) => void) | null = null;

  async putStream(path: string, size: number, source: ByteStream): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve)); // creating folders, opening files
    this.beforeFirst?.();
    this.sent = [];
    let received = 0;
    for await (const part of source) {
      this.sent.push(part.slice());
      this.onReceived?.((received += part.length), size);
    }
    const whole = new Uint8Array(Buffer.concat(this.sent));
    assert.equal(whole.length, size);
    await this.put(path, whole);
  }
  override async get(path: string, range?: { start: number; end: number }): Promise<Uint8Array> {
    const out = await super.get(path, range);
    this.largestRead = Math.max(this.largestRead, out.length);
    return out;
  }
}

const vaultOn = async (backend: StorageBackend) =>
  (await Vault.create(backend, "pw", { argon2: FAST_ARGON2 })).vault;

describe("storing a file from a stream", () => {
  for (const [label, make] of [
    ["a backend that streams", () => new StreamingMemory()],
    ["a backend that does not", () => new MemoryBackend()],
  ] as const) {
    it(`round-trips on ${label}`, async () => {
      const backend = make();
      const vault = await vaultOn(backend);
      for (const size of [0, 1, 262144, 5 * MB + 3]) {
        const data = randomBytes(size);
        const path = await vault.writeStream(`dir/${size}.bin`, size, pieces(data, 100_003));
        assert.equal(path, `dir/${size}.bin`);
        assert.deepEqual(await vault.readFile(path), data, `${size} written as a stream`);
        const back: Uint8Array[] = [];
        await vault.readStream(path, (part) => void back.push(part.slice()));
        assert.deepEqual(new Uint8Array(Buffer.concat(back)), data, `${size} read as a stream`);
      }
      assert.equal((await fsck(vault, { deep: true })).healthy, true);
    });

    it(`stores nothing when the source is not as long as it said, on ${label}`, async () => {
      const backend = make();
      const vault = await vaultOn(backend);
      for (const [size, given] of [[100, 99], [100, 101], [0, 1], [5 * MB, 4 * MB], [4 * MB, 5 * MB]] as const) {
        await assert.rejects(() => vault.writeStream("f.bin", size, [randomBytes(given)]), FormatError, `${given} of ${size}`);
        assert.equal(await vault.exists("f.bin"), false);
      }
      const broken = async function* () {
        yield randomBytes(50);
        throw new Error("the file was removed");
      };
      await assert.rejects(() => vault.writeStream("f.bin", 100, broken()), /the file was removed/);
      assert.equal(await vault.exists("f.bin"), false);
      // The name is free again afterwards.
      assert.equal(await vault.writeStream("f.bin", 3, [randomBytes(3)]), "f.bin");
    });
  }

  it("stores nothing once the vault is locked, and sends nothing under a wiped key", async () => {
    const size = 13 * MB;
    for (const at of [0, 1, 5, 12, 13]) {
      const backend = new StreamingMemory();
      const vault = await vaultOn(backend);
      const source = async function* () {
        for (let i = 0; i < 13; i++) {
          if (i === at) vault.lock();
          yield randomBytes(MB);
        }
        if (at === 13) vault.lock();
      };
      await assert.rejects(() => vault.writeStream("video.mp4", size, source()), LockedError, `lock at ${at}`);
      assert.deepEqual(readableWithZeroKey(backend, vault.vaultId), []);
      const again = await Vault.unlockWithPassword(backend, "pw");
      assert.deepEqual(await again.list(""), []);
    }

    // Locked while the backend is busy with the very last piece, with the object not visible yet.
    const late = new StreamingMemory();
    const lateVault = await vaultOn(late);
    late.onReceived = (received, all) => void (received === all && lateVault.lock());
    await assert.rejects(() => lateVault.writeStream("a.bin", 10, [randomBytes(10)]), LockedError);
    assert.deepEqual(await (await Vault.unlockWithPassword(late, "pw")).list(""), []);

    // Locked before the backend asks for the first byte: not even a header may leave.
    const backend = new StreamingMemory();
    const vault = await vaultOn(backend);
    backend.beforeFirst = () => vault.lock();
    await assert.rejects(() => vault.writeStream("a.bin", 10, [randomBytes(10)]), LockedError);
    assert.deepEqual(backend.sent, []);
  });

  it("stores nothing when the lock lands during the encryption itself", async () => {
    const backend = new MemoryBackend();
    const vault = await vaultOn(backend);
    await vault.mkdirp("dir");
    const before = new Set(backend.objects.keys());
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    const spy = mock.method(crypto.subtle, "encrypt", (...args: Parameters<typeof encrypt>) => {
      vault.lock();
      return encrypt(...args);
    });
    try {
      await assert.rejects(() => vault.writeFile("dir/a.txt", text("a")), LockedError);
      await assert.rejects(() => vault.writeFile("b.txt", text("b")), LockedError);
    } finally {
      spy.mock.restore();
    }
    assert.deepEqual(new Set(backend.objects.keys()), before);
  });

  it("never holds more than a few windows of a file, in either direction", async () => {
    const size = 64 * MB;
    let produced = 0;
    let consumed = 0;
    let widest = 0;
    const track = () => (widest = Math.max(widest, Math.abs(produced - consumed)));
    class Counting extends MemoryBackend {
      async putStream(path: string, _size: number, source: ByteStream): Promise<void> {
        const parts: Uint8Array[] = [];
        for await (const part of source) {
          parts.push(part);
          consumed += part.length;
          track();
        }
        await this.put(path, new Uint8Array(Buffer.concat(parts)));
      }
    }
    const vault = await vaultOn(new Counting());
    const block = randomBytes(MB);
    const source = async function* () {
      for (let i = 0; i < size / MB; i++) {
        produced += MB;
        track();
        yield block;
      }
    };
    consumed = 0; // the vault's own small objects came through here as well
    await vault.writeStream("big.bin", size, source());
    assert.ok(widest <= 10 * MB, `${widest} bytes were waiting on the way in`);

    const reader = new StreamingMemory();
    for (const [path, data] of (vault.backend as MemoryBackend).objects) reader.objects.set(path, data);
    const other = await Vault.unlockWithPassword(reader, "pw");
    let total = 0;
    await other.readStream("big.bin", async (part) => {
      total += part.length;
      await new Promise((resolve) => setImmediate(resolve));
    });
    assert.equal(total, size);
    assert.ok(reader.largestRead <= 5 * MB, `${reader.largestRead} bytes were fetched at once`);
  });

  it("takes a Blob from a file picker", async () => {
    const vault = await vaultOn(new MemoryBackend());
    const data = randomBytes(9 * MB + 1);
    const blob = new Blob([new Uint8Array(data)]);
    await vault.writeStream("picked.bin", blob.size, blobStream(blob));
    assert.deepEqual(await vault.readFile("picked.bin"), data);
  });
});

describe("reading a file while the vault gets locked", () => {
  it("says locked, not damaged, wherever the lock lands", async () => {
    for (let at = 1; ; at++) {
      const backend = new SlowBackend();
      const vault = await vaultOn(backend);
      await vault.writeFile("dir/f.bin", randomBytes(9 * MB));
      backend.ops = 0;
      backend.hook = () => void (backend.ops === at && setImmediate(() => vault.lock()));
      const outcome = await vault.readStream("dir/f.bin", () => {}).then(() => "read", (error: unknown) => error);
      if (outcome !== "read") assert.ok(outcome instanceof LockedError, `op ${at}: ${String(outcome)}`);
      if (backend.ops < at) break;
      assert.ok(at < 30);
    }
  });

  it("names the file that is not there", async () => {
    const vault = await vaultOn(new MemoryBackend());
    await assert.rejects(() => vault.readStream("a/b.txt", () => {}), (e: unknown) => e instanceof NotFoundError && /a\/b\.txt/.test(e.message));
    await vault.mkdirp("a");
    await assert.rejects(() => vault.readStream("a/b.txt", () => {}), (e: unknown) => e instanceof NotFoundError && /a\/b\.txt/.test(e.message));
  });
});

describe("moving an object on a store that cannot", () => {
  it("copies it in windows, and keeps the original until the copy is there", async () => {
    const backend = new StreamingMemory();
    (backend as { move?: unknown }).move = undefined;
    await backend.put("from", randomBytes(10 * MB));
    const before = backend.objects.get("from") as Uint8Array;
    await moveObject(backend, "from", "to");
    assert.deepEqual(backend.objects.get("to"), before);
    assert.equal(backend.objects.has("from"), false);
    assert.ok(backend.largestRead <= 4 * MB);

    backend.putStream = async () => {}; // says yes and stores nothing
    await assert.rejects(() => moveObject(backend, "to", "elsewhere"), /did not land/);
    assert.deepEqual(backend.objects.get("to"), before);
    await assert.rejects(() => moveObject(backend, "missing", "x"), NotFoundError);
  });
});

describe("exporting large files", () => {
  const archiveOf = async (vault: Vault) => {
    const chunks: Uint8Array[] = [];
    const seen: number[] = [];
    const summary = await exportVault(vault, (chunk) => void chunks.push(chunk.slice()), {
      onProgress: ({ bytesDone }) => seen.push(bytesDone),
    });
    const zip = await ZipReader.open(bytesSource(new Uint8Array(Buffer.concat(chunks))));
    return { summary, zip, seen, largest: Math.max(...chunks.map((chunk) => chunk.length)) };
  };

  it("streams them into an archive that reads back the same", async () => {
    const vault = await vaultOn(new StreamingMemory());
    const video = randomBytes(17 * MB + 7);
    await vault.writeFile("small.txt", text("small"));
    await vault.writeStream("video.mp4", video.length, [video]);
    const { summary, zip, seen, largest } = await archiveOf(vault);
    assert.deepEqual(summary.failures, []);
    assert.deepEqual(zip.entries.map((entry) => entry.name), ["small.txt", "video.mp4"]);
    assert.deepEqual(await zip.readEntry(zip.entries[1]!), video);
    assert.ok(largest <= 5 * MB, `${largest} bytes were handed over at once`);
    assert.ok(seen.length > 3 && seen.every((n, i) => i === 0 || n >= seen[i - 1]!), "progress moves within a file");
    assert.equal(seen.at(-1), summary.bytes);
  });

  it("leaves a damaged one out whole, and the archive intact", async () => {
    const backend = new StreamingMemory();
    const vault = await vaultOn(backend);
    await vault.writeStream("bad.mp4", 17 * MB, [randomBytes(17 * MB)]);
    const object = [...backend.objects.entries()].find(([, data]) => data.length > 16 * MB)![1];
    object[object.length - 1]! ^= 1; // only the very last chunk
    await vault.writeFile("good.txt", text("good"));
    const { summary, zip } = await archiveOf(vault);
    assert.deepEqual(summary.failures.map((f) => f.path), ["bad.mp4"]);
    assert.deepEqual(zip.entries.map((entry) => entry.name), ["good.txt"]);
    assert.deepEqual(await zip.readEntry(zip.entries[0]!), text("good"));
  });

  it("stops in the middle of one when cancelled", async () => {
    const vault = await vaultOn(new StreamingMemory());
    await vault.writeStream("video.mp4", 20 * MB, [randomBytes(20 * MB)]);
    const signal = { aborted: false };
    let bytes = 0;
    await assert.rejects(
      () => exportVault(vault, (chunk) => { bytes += chunk.length; signal.aborted = bytes > 0; }, { signal }),
      /cancelled/,
    );
    assert.ok(bytes < 10 * MB);
  });
});

describe("importing large items", () => {
  it("streams a long video, stored or compressed, and still knows a duplicate", async () => {
    const video = randomBytes(17 * MB);
    const flat = new Uint8Array(20 * MB).fill(65); // compresses to almost nothing
    const zip = await buildZip([
      { name: "Takeout/Google Photos/Trip/video.mp4", data: video },
      { name: "Takeout/Google Photos/Trip/flat.mp4", data: flat, deflate: true },
      { name: "Takeout/Google Photos/Best of/video.mp4", data: video },
      { name: "Takeout/Google Photos/Trip/broken.mp4", data: randomBytes(17 * MB + 1), badCrc: true },
    ]);
    const backend = new StreamingMemory();
    const vault = await vaultOn(backend);
    const index: never[] = [];
    const summary = await importArchive(vault, bytesSource(zip), "t.zip", emptyCheckpoint(), index);
    assert.deepEqual([summary.imported, summary.duplicates, summary.failed], [2, 1, 1]);
    assert.match(summary.failures[0]!.reason, /CRC/);
    const [first, second] = index as unknown as Array<{ vaultPath: string }>;
    assert.deepEqual(await vault.readFile(first!.vaultPath), video);
    assert.deepEqual(await vault.readFile(second!.vaultPath), flat);
    assert.equal((await fsck(vault, { deep: true })).healthy, true);
  });

  it("calls broken compressed data damaged, and a source that fails by its own name", async () => {
    const zip = await buildZip([{ name: "p/a.jpg", data: new Uint8Array(5000).fill(7), deflate: true }]);
    const broken = zip.slice();
    broken.fill(0xff, 40, 48); // inside the compressed data
    const reader = await ZipReader.open(bytesSource(broken));
    await assert.rejects(() => reader.readEntry(reader.entries[0]!), FormatError);

    // An entry that unpacks to more than it says, with a checksum that fits: stopped early, not believed.
    const honest = await ZipReader.open(bytesSource(await buildZip([
      { name: "bomb.jpg", data: new Uint8Array(20 * MB).fill(7), deflate: true },
    ])));
    const lying = { ...honest.entries[0]!, uncompressedSize: 1000 };
    let unpacked = 0;
    await assert.rejects(async () => {
      for await (const part of honest.streamEntry(lying)) unpacked += part.length;
    }, /does not have the 1000 bytes/);
    assert.ok(unpacked <= 1000, `${unpacked} bytes got out`);

    let gone = false;
    const source = {
      size: zip.length,
      read: async (start: number, end: number) => {
        if (gone && end - start < 1000 && start > 30) throw new Error("the drive was unplugged");
        return zip.subarray(start, end);
      },
    };
    const other = await ZipReader.open(source);
    gone = true;
    await assert.rejects(() => other.readEntry(other.entries[0]!), /unplugged/);
    await new Promise((resolve) => setTimeout(resolve, 20)); // nothing left behind that rejects later
  });
});
