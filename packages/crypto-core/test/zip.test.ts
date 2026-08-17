import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FormatError, ZipReader, bytesSource, crc32 } from "../src/index.ts";
import { buildZip } from "./zip-fixture.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function text(s: string): Uint8Array {
  return encoder.encode(s);
}

describe("crc32", () => {
  it("matches the standard check value", () => {
    // The canonical CRC-32 test vector: "123456789" → 0xCBF43926.
    assert.equal(crc32(text("123456789")), 0xcbf43926);
  });

  it("is zero for empty input", () => {
    assert.equal(crc32(new Uint8Array(0)), 0);
  });
});

describe("ZipReader", () => {
  it("reads stored and deflated entries", async () => {
    // Highly compressible, so deflate actually engages rather than falling back to stored.
    const large = text("photo-bytes ".repeat(500));
    const zip = await buildZip([
      { name: "a.txt", data: text("hello") },
      { name: "b.txt", data: large, deflate: true },
    ]);

    const reader = await ZipReader.open(bytesSource(zip));
    assert.equal(reader.entries.length, 2);
    assert.equal(decoder.decode(await reader.readEntry(reader.entries[0]!)), "hello");
    assert.deepEqual(await reader.readEntry(reader.entries[1]!), large);
  });

  it("handles an empty entry and a directory entry", async () => {
    const zip = await buildZip([
      { name: "Takeout/Google Photos", isDirectory: true },
      { name: "empty.txt", data: new Uint8Array(0) },
    ]);
    const reader = await ZipReader.open(bytesSource(zip));
    assert.equal(reader.entries[0]!.isDirectory, true);
    assert.equal((await reader.readEntry(reader.entries[1]!)).length, 0);
  });

  it("computes the data offset from the local header, not the central one", async () => {
    // The local extra field is longer than the central one here. Assuming they match — a common
    // shortcut — shifts every read by 64 bytes and surfaces as bogus "corrupt archive" errors.
    const zip = await buildZip([{ name: "x.bin", data: text("payload"), localExtraBytes: 64 }]);
    const reader = await ZipReader.open(bytesSource(zip));
    assert.equal(decoder.decode(await reader.readEntry(reader.entries[0]!)), "payload");
  });

  it("reads ZIP64 sizes and offsets from the extra field", async () => {
    const zip = await buildZip([
      { name: "small.txt", data: text("one") },
      { name: "big.txt", data: text("two"), zip64: true },
    ]);
    const reader = await ZipReader.open(bytesSource(zip));
    assert.equal(reader.entries.length, 2);
    const big = reader.entries.find((e) => e.name === "big.txt");
    assert.ok(big);
    assert.equal(big.uncompressedSize, 3);
    assert.equal(decoder.decode(await reader.readEntry(big)), "two");
  });

  it("rejects a corrupt entry rather than importing damaged bytes", async () => {
    const zip = await buildZip([{ name: "bad.jpg", data: text("original"), badCrc: true }]);
    const reader = await ZipReader.open(bytesSource(zip));
    await assert.rejects(() => reader.readEntry(reader.entries[0]!), /CRC/);
  });

  it("rejects encrypted archives with an actionable message", async () => {
    const zip = await buildZip([{ name: "secret.jpg", data: text("x"), encrypted: true }]);
    await assert.rejects(() => ZipReader.open(bytesSource(zip)), (error: Error) => {
      assert.ok(error instanceof FormatError);
      assert.match(error.message, /password-protected/);
      return true;
    });
  });

  it("rejects unsupported compression methods", async () => {
    const zip = await buildZip([{ name: "lzma.bin", data: text("x"), method: 14 }]);
    const reader = await ZipReader.open(bytesSource(zip));
    await assert.rejects(() => reader.readEntry(reader.entries[0]!), /compression method 14/);
  });

  it("rejects a file with no end-of-central-directory record", async () => {
    await assert.rejects(
      () => ZipReader.open(bytesSource(text("this is a jpeg, not a zip"))),
      /not a zip archive/,
    );
  });

  it("rejects a truncated archive", async () => {
    const zip = await buildZip([{ name: "a.txt", data: text("hello") }]);
    // Keep the EOCD but drop the payload it points at.
    const truncated = new Uint8Array(zip.length - 22);
    truncated.set(zip.subarray(zip.length - truncated.length));
    await assert.rejects(() => ZipReader.open(bytesSource(truncated)));
  });

  it("enforces the per-entry size limit before allocating", async () => {
    const zip = await buildZip([{ name: "huge.mp4", data: text("x".repeat(1000)) }]);
    const reader = await ZipReader.open(bytesSource(zip));
    await assert.rejects(
      () => reader.readEntry(reader.entries[0]!, { maxBytes: 100 }),
      /above the 100-byte limit/,
    );
  });

  it("reads only the ranges it needs", async () => {
    const zip = await buildZip([{ name: "a.txt", data: text("hello") }]);
    const base = bytesSource(zip);
    let bytesRead = 0;
    const counting = {
      size: base.size,
      async read(start: number, end: number) {
        const slice = await base.read(start, end);
        bytesRead += slice.length;
        return slice;
      },
    };

    const reader = await ZipReader.open(counting);
    await reader.readEntry(reader.entries[0]!);
    // The point of the design: a 50 GB archive must not be pulled through memory to read one photo.
    assert.ok(bytesRead < zip.length * 2, `read ${bytesRead} bytes for a ${zip.length}-byte archive`);
  });
});
