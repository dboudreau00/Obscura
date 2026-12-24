/** Small pictures: the right way up, never at the cost of the tab, and gone with the key. */

import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";

import type { Page } from "playwright-core";

import { readImageHead } from "../src/imageHead.ts";
import { complaints, newProfile } from "./harness.ts";
import { serveTools, toolsTab } from "./tools.ts";

// ── the first bytes ───────────────────────────────────────────────────────────

const u8 = (...parts: Array<number | string | number[]>): Uint8Array =>
  new Uint8Array(parts.flatMap((part) => (typeof part === "string" ? [...part].map((char) => char.charCodeAt(0)) : part)));
const be16 = (n: number) => [n >> 8, n & 255];
const be32 = (n: number) => [...be16(n >>> 16), ...be16(n & 0xffff)];
const le16 = (n: number) => be16(n).reverse();
const le32 = (n: number) => be32(n).reverse();
const padded = (bytes: Uint8Array) => new Uint8Array([...bytes, ...new Array(64).fill(0)]);

const png = (width: number, height: number) => padded(u8([0x89], "PNG\r\n\x1a\n", be32(13), "IHDR", be32(width), be32(height), 8, 2, 0, 0, 0));
const exif = (orientation: number, little = false) => {
  const [n16, n32] = little ? [le16, le32] : [be16, be32];
  const tiff = [...u8(little ? "II" : "MM"), ...n16(42), ...n32(8), ...n16(1), ...n16(0x0112), ...n16(3), ...n32(1), ...n16(orientation), 0, 0, ...n32(0)];
  return u8([0xff, 0xe1], be16(8 + tiff.length), "Exif\0\0", tiff);
};
const jpeg = (width: number, height: number, ...before: Uint8Array[]) =>
  padded(u8([0xff, 0xd8], [0xff, 0xe0], be16(4), 1, 2, ...before.map((part) => [...part]), [0xff, 0xff, 0xc2], be16(17), 8, be16(height), be16(width), 3));
const box = (name: string, ...content: Array<Uint8Array | number[]>): number[] => {
  const inside = content.flatMap((part) => [...part]);
  return [...be32(8 + inside.length), ...u8(name), ...inside];
};
const ispe = (width: number, height: number) => box("ispe", [0, 0, 0, 0], be32(width), be32(height));
const avif = (brand: string, ...sizes: number[][]) =>
  padded(u8(box("ftyp", u8(brand), be32(0), u8("mif1")), box("meta", [0, 0, 0, 0], box("hdlr", [1, 2, 3]), box("iprp", box("ipco", ...sizes)))));
const webp = (kind: string, ...rest: Array<number | number[]>) => padded(u8("RIFF", le32(100), "WEBP", kind, le32(50), ...rest));

describe("what a picture says about itself", () => {
  const size = (bytes: Uint8Array) => {
    const head = readImageHead(bytes);
    return head === null || head === "more" ? head : `${head.type.slice(6)} ${head.width}x${head.height}${head.onItsSide ? " on its side" : ""}`;
  };

  it("is understood in every format that a browser shows", () => {
    assert.equal(size(png(4000, 3000)), "png 4000x3000");
    assert.equal(size(jpeg(4032, 3024)), "jpeg 4032x3024");
    for (const orientation of [1, 2, 3, 4]) assert.equal(size(jpeg(40, 30, exif(orientation))), "jpeg 40x30");
    for (const orientation of [5, 6, 7, 8]) {
      assert.equal(size(jpeg(40, 30, exif(orientation))), "jpeg 40x30 on its side");
      assert.equal(size(jpeg(40, 30, exif(orientation, true))), "jpeg 40x30 on its side");
    }
    assert.equal(size(webp("VP8X", [0, 0, 0, 0], le32(1999).slice(0, 3), le32(999).slice(0, 3))), "webp 2000x1000");
    assert.equal(size(webp("VP8 ", [0, 0, 0, 0x9d, 1, 0x2a], le16(640), le16(480))), "webp 640x480");
    assert.equal(size(webp("VP8L", 0x2f, le32((99 << 14) | 199))), "webp 200x100");
    assert.equal(size(padded(u8("BM", new Array(12).fill(0), le32(40), le32(300), le32(-200)))), "bmp 300x200");
    assert.equal(size(avif("avif", ispe(512, 512), ispe(4000, 2000))), "avif 4000x2000");
    assert.equal(size(avif("heic", ispe(4032, 3024))), "heic 4032x3024");
    assert.equal(size(padded(u8("GIF89a", le16(30), le16(20), 0x80, 0, 0, new Array(6).fill(0), [0x21, 0xf9, 4, 0, 0, 0, 0, 0], 0x2c, le16(0), le16(0), le16(30), le16(20)))), "gif 30x20");
  });

  it("is not taken at its word when a frame is larger than the whole", () => {
    assert.equal(size(padded(u8("GIF89a", le16(1), le16(1), 0, 0, 0, 0x2c, le16(5), le16(5), le16(60_000), le16(60_000)))), "gif 60005x60005");
  });

  it("can lie further down, and is asked for again when there is more", () => {
    const large = u8([0xff, 0xe2], be16(60_000), new Array(59_998).fill(0));
    const photo = jpeg(4032, 3024, exif(6), large, large);
    assert.equal(size(photo.subarray(0, 20)), "more");
    assert.equal(size(photo.subarray(0, 70_000)), "more");
    assert.equal(size(photo), "jpeg 4032x3024 on its side");
    assert.equal(size(avif("avif", ispe(40, 20)).subarray(0, 60)), "more");
  });

  it("is nothing where there is no picture, and never the end of the program", () => {
    for (const bytes of [new Uint8Array(100), u8("%PDF-1.7", new Array(60).fill(32)), png(0, 10), jpeg(0, 10), u8([0xff, 0xd8, 0xff, 0xda], be16(12), new Array(60).fill(1)), webp("JUNK")]) {
      assert.equal(size(bytes), null);
    }
    // Whatever somebody puts into a file, in a thousand variations.
    let seed = 3;
    const dice = (sides: number) => (seed = (seed * 48271) % 2147483647) % sides;
    const starts = [png(9, 9), jpeg(9, 9, exif(6)), avif("avif", ispe(9, 9)), webp("VP8X", 1), padded(u8("GIF89a", le16(3), le16(3), 0xf7)), padded(u8("BM"))];
    for (let i = 0; i < 6000; i++) {
      const bytes = (starts[i % starts.length] as Uint8Array).slice(0, 33 + dice(120));
      for (let change = dice(6); change >= 0; change--) bytes[dice(bytes.length)] = dice(256);
      const head = readImageHead(bytes);
      assert.ok(head === null || head === "more" || (head.width > 0 && head.height > 0));
    }
  });
});

// ── in a browser ──────────────────────────────────────────────────────────────

let base = "";
let page: Page;
before(async () => {
  base = await serveTools();
});
beforeEach(async (test) => {
  if (!(test as { fullName?: string }).fullName?.startsWith("what a picture")) page = await toolsTab(await newProfile(base));
});

describe("small pictures", () => {
  for (const decoder of ["ImageDecoder", "createImageBitmap"] as const) {
    it(`are the right way up however the camera was held, with ${decoder}`, async () => {
      const result = await page.evaluate(async (decoder) => {
        if (decoder === "createImageBitmap") Object.assign(window, { ImageDecoder: undefined });
        const upright = await t.quarters(1600, 800);
        const out: Record<number, string> = {};
        for (let orientation = 1; orientation <= 8; orientation++) {
          const file = t.turned(upright, orientation);
          const maker = new t.ThumbnailMaker({ readStream: async (_, sink) => sink(file) });
          out[orientation] = await t.corners((await maker.make({ path: "a.jpg", width: 128, height: 64 }, new AbortController().signal))!);
        }
        return out;
      }, decoder);
      assert.deepEqual(result, {
        1: "128x64 RGBY",
        2: "128x64 GRYB",
        3: "128x64 YBGR",
        4: "128x64 BYRG",
        5: "128x64 RBGY",
        6: "128x64 BRYG",
        7: "128x64 YGBR",
        8: "128x64 GYRB",
      });
    });
  }

  it("fill the shape they were asked for, and are never blown up", async () => {
    const result = await page.evaluate(async () => {
      const make = async (width: number, height: number, type: string, wide: number, high: number) => {
        const file = await t.quarters(width, height, type);
        const maker = new t.ThumbnailMaker({ readStream: async (_, sink) => sink(file) });
        return t.corners((await maker.make({ path: "a", width: wide, height: high }, new AbortController().signal))!);
      };
      return [
        await make(3000, 2000, "image/jpeg", 256, 256),
        await make(3000, 200, "image/png", 256, 256), // a panorama
        await make(200, 3000, "image/webp", 448, 256),
        await make(40, 30, "image/png", 256, 256),
        await make(4032, 3024, "image/jpeg", 192, 320),
      ];
    });
    assert.deepEqual(result, ["256x256 RGBY", "200x200 RGBY", "200x114 RGBY", "30x30 RGBY", "192x320 RGBY"]);
  });

  it("lay a picture with holes in it on the colour of the tile", async () => {
    const pixel = await page.evaluate(async () => {
      const canvas = new OffscreenCanvas(100, 100);
      canvas.getContext("2d")!.clearRect(0, 0, 100, 100);
      const file = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
      const maker = new t.ThumbnailMaker({ readStream: async (_, sink) => sink(file) });
      const bitmap = await createImageBitmap((await maker.make({ path: "a.png", width: 64, height: 64 }, new AbortController().signal))!);
      const context = new OffscreenCanvas(64, 64).getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      return [...context.getImageData(30, 30, 1, 1).data].map((part) => Math.round(part / 4));
    });
    assert.deepEqual(pixel, [0x15, 0x15, 0x1d, 0xff].map((part) => Math.round(part / 4)));
  });

  it("are none for what is damaged or no picture at all, and that is not tried twice", async () => {
    const result = await page.evaluate(async () => {
      const photo = await t.quarters(800, 600);
      const junk = photo.map((byte, i) => (i > 400 ? (i * 7) & 0xff : byte));
      const files: Record<string, Uint8Array> = {
        "cut off.jpg": photo.subarray(0, 700),
        "junk.jpg": junk.subarray(0, 900),
        "empty.jpg": new Uint8Array(0),
        "letter.jpg": new TextEncoder().encode("Dear Alice, ".repeat(50)),
        "whole.jpg": photo,
        "a png in truth.jpg": await t.quarters(80, 60, "image/png"),
      };
      const reads: string[] = [];
      const maker = new t.ThumbnailMaker({
        readStream: async (path, sink) => {
          reads.push(path);
          if (files[path]!.length) await sink(files[path]!);
        },
      });
      const out: Record<string, boolean> = {};
      for (const path of [...Object.keys(files), ...Object.keys(files)]) out[path] = (await maker.make({ path, width: 64, height: 64 }, new AbortController().signal)) !== null;
      return { out, reads: reads.length };
    });
    assert.deepEqual(result, {
      out: { "cut off.jpg": false, "junk.jpg": false, "empty.jpg": false, "letter.jpg": false, "whole.jpg": true, "a png in truth.jpg": true },
      reads: 6,
    });
  });

  it("do not decode a picture that would need gigabytes, nor read a file that is far too large", async () => {
    const bombs = [png(60_000, 60_000), jpeg(65_000, 65_000), padded(u8("GIF89a", le16(9), le16(9), 0, 0, 0, 0x2c, le16(0), le16(0), le16(65_535), le16(65_535)))];
    const result = await page.evaluate(async (bombs) => {
      const decoded: string[] = [];
      const real = createImageBitmap;
      Object.assign(window, {
        createImageBitmap: (...args: Parameters<typeof real>) => (decoded.push("bitmap"), real(...args)),
        ImageDecoder: class {
          constructor() {
            decoded.push("decoder");
          }
        },
      });
      let parts = 0;
      const none = new AbortController().signal;
      const answers = [];
      for (const bomb of bombs) {
        const maker = new t.ThumbnailMaker({
          readStream: async (_, sink) => {
            for (let i = 0; i < 100; i++) await sink(i === 0 ? new Uint8Array(bomb) : new Uint8Array(256 * 1024)), parts++;
          },
        });
        answers.push(await maker.make({ path: "bomb", width: 64, height: 64 }, none));
      }
      const refusedAfter = parts;
      // Large, and it says so only while it is being read.
      let read = 0;
      const photo = await t.quarters(80, 60);
      const endless = new t.ThumbnailMaker({
        readStream: async (_, sink) => {
          await sink(photo);
          for (;;) {
            await sink(new Uint8Array(1024 * 1024));
            read++;
          }
        },
      });
      answers.push(await endless.make({ path: "endless", width: 64, height: 64 }, none));
      let begun = 0;
      const never = new t.ThumbnailMaker({ readStream: async () => void begun++ });
      answers.push(await never.make({ path: "film.jpg", size: 41 * 1024 * 1024, width: 64, height: 64 }, none));
      return { answers, refusedAfter, decoded, read, begun };
    }, bombs.map((bomb) => [...bomb]));
    assert.deepEqual(result, { answers: [null, null, null, null, null], refusedAfter: 0, decoded: [], read: 39, begun: 0 });
  });

  it("are made two at a time, in order, and not for tiles that have scrolled away", async () => {
    const result = await page.evaluate(async () => {
      const photo = await t.quarters(80, 60);
      const begun: string[] = [];
      const go: Record<string, () => void> = {};
      const maker = new t.ThumbnailMaker({
        readStream: async (path, sink) => {
          begun.push(path);
          await new Promise<void>((resolve) => (go[path] = resolve));
          await sink(photo);
        },
      });
      const scrolled = new AbortController();
      const ask = (path: string, signal = new AbortController().signal) =>
        maker.make({ path, width: 64, height: 64 }, signal).then((picture) => (picture ? "made" : "none"), (error: Error) => error.message);
      const turn = () => new Promise((resolve) => setTimeout(resolve, 60));

      const answers = [ask("a"), ask("b"), ask("c", scrolled.signal), ask("d"), ask("a"), ask("e", scrolled.signal), ask("d")];
      await turn();
      const first = [...begun];
      scrolled.abort();
      go.a!();
      await turn();
      const second = [...begun];
      go.b!();
      go.d!();
      return { first, second, answers: await Promise.all(answers), begun };
    });
    assert.deepEqual(result, {
      first: ["a", "b"],
      second: ["a", "b", "d"],
      answers: ["made", "made", "Stopped.", "made", "made", "Stopped.", "made"],
      begun: ["a", "b", "d"],
    });
  });

  it("finish what they have begun when nobody waits for it any more, and have it at hand then", async () => {
    const result = await page.evaluate(async () => {
      const photo = await t.quarters(80, 60);
      let reads = 0;
      let go = () => {};
      const maker = new t.ThumbnailMaker({
        readStream: async (_, sink) => {
          reads++;
          await new Promise<void>((resolve) => (go = resolve));
          await sink(photo);
        },
      });
      const gone = new AbortController();
      const first = maker.make({ path: "a", width: 64, height: 64 }, gone.signal).catch((error: Error) => error.message);
      gone.abort();
      const again = maker.make({ path: "a", width: 64, height: 64 }, new AbortController().signal);
      go();
      return { first: await first, again: (await again) !== null, reads };
    });
    assert.deepEqual(result, { first: "Stopped.", again: true, reads: 1 });
  });

  it("keep to their budget, and let go of what nobody has looked at for longest", async () => {
    const result = await page.evaluate(async () => {
      const photo = await t.quarters(800, 600);
      const reads: string[] = [];
      const read = { readStream: async (path: string, sink: (part: Uint8Array) => void | Promise<void>) => void (reads.push(path), await sink(photo)) };
      const none = new AbortController().signal;
      const one = (await new t.ThumbnailMaker(read).make({ path: "one", width: 64, height: 64 }, none))!.size;
      const maker = new t.ThumbnailMaker(read, () => 2, one * 5);
      reads.length = 0;
      const ask = (path: string) => maker.make({ path, width: 64, height: 64 }, none);
      for (const path of ["a", "b", "c", "d", "e"]) await ask(path);
      await ask("a"); // looked at again
      await ask("f");
      await ask("g");
      const size = maker.size;
      reads.length = 0;
      for (const path of ["a", "d", "e", "f", "g", "b"]) await ask(path);
      return { fits: size.bytes <= one * 5, pictures: size.pictures, reads };
    });
    assert.deepEqual(result, { fits: true, pictures: 5, reads: ["b"] });
  });

  it("decode two large pictures one after the other", async () => {
    const heads = [png(9000, 8000), png(8000, 9000), png(100, 100)].map((head) => [...head]);
    const most = await page.evaluate(async (heads) => {
      let now = 0;
      let most = 0;
      Object.assign(window, {
        createImageBitmap: async (blob: Blob) => {
          const head = new DataView(await blob.arrayBuffer());
          const pixels = head.getUint32(16) * head.getUint32(20);
          most = Math.max(most, (now += pixels));
          await new Promise((resolve) => setTimeout(resolve, 40));
          now -= pixels;
          return new OffscreenCanvas(10, 10).transferToImageBitmap();
        },
      });
      const maker = new t.ThumbnailMaker({ readStream: async (path, sink) => sink(new Uint8Array(heads[Number(path)]!)) });
      for (let i = 0; i < 10; i++) new OffscreenCanvas(10, 10).getContext("2d");
      await Promise.all(["0", "1", "2"].map((path) => maker.make({ path, width: 64, height: 64 }, new AbortController().signal).catch(() => null)));
      return most;
    }, heads);
    assert.equal(most, 9000 * 8000 + 100 * 100);
  });

  it("are not given up for good when the storage was away for a moment", async () => {
    const result = await page.evaluate(async () => {
      const photo = await t.quarters(80, 60);
      let away = true;
      const maker = new t.ThumbnailMaker({
        readStream: async (_, sink) => {
          if (away) throw new t.core.StorageUnavailableError("unplugged");
          await sink(photo);
        },
      });
      const ask = () => maker.make({ path: "a", width: 64, height: 64 }, new AbortController().signal).then((picture) => (picture ? "made" : "none"), (error: { code?: string }) => error.code);
      const first = await ask();
      away = false;
      return [first, await ask()];
    });
    assert.deepEqual(result, ["storage-unavailable", "made"]);
  });

  it("are thrown away before the vault says that it is locked, also the one that is being drawn", async () => {
    const events = await page.evaluate(async () => {
      const events: string[] = [];
      const real = createImageBitmap;
      let begun = () => {};
      const drawing = new Promise<void>((resolve) => (begun = resolve));
      Object.assign(window, {
        createImageBitmap: async (blob: Blob, options: ImageBitmapOptions) => {
          begun();
          const bitmap = await real(blob, options);
          await new Promise((resolve) => setTimeout(resolve, 50));
          events.push("decoded");
          return bitmap;
        },
      });
      const file = await t.quarters(80, 60, "image/png");
      const maker = new t.ThumbnailMaker({
        readStream: async (path, sink) => {
          if (path === "slow") await new Promise(() => {}); // a connection that hangs
          await sink(file);
        },
      });
      const ask = (path: string) => maker.make({ path, width: 64, height: 64 }, new AbortController().signal).catch((error: { code?: string }) => events.push(`${path} ${error.code}`));
      void ask("a");
      void ask("slow");
      await drawing;
      await maker.close();
      events.push("closed");
      return events;
    });
    assert.deepEqual(events, ["a locked", "slow locked", "decoded", "closed"]);
  });

  it("are gone when the vault is locked, together with what is under way", async () => {
    const result = await page.evaluate(async () => {
      const photo = await t.quarters(800, 600);
      let go = () => {};
      const maker = new t.ThumbnailMaker({
        readStream: async (path, sink) => {
          if (path !== "done") await new Promise<void>((resolve) => (go = resolve));
          await sink(photo);
        },
      });
      const ask = (path: string) =>
        maker.make({ path, width: 64, height: 64 }, new AbortController().signal).then((picture) => (picture ? "made" : "none"), (error: { code?: string }) => error.code);
      const answers = [await ask("done")];
      const waiting = ["a", "b", "c"].map(ask);
      await new Promise((resolve) => setTimeout(resolve, 20));
      maker.close();
      go();
      answers.push(...((await Promise.all(waiting)) as string[]), (await ask("done")) as string);
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { answers, size: maker.size };
    });
    assert.deepEqual(result, { answers: ["made", "locked", "locked", "locked", "locked"], size: { pictures: 0, bytes: 0 } });
  });
});

it("made the browser complain about nothing", () => assert.deepEqual(complaints, []));
