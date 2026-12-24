/**
 * Small pictures of the photos in a vault.
 *
 * Made here from the decrypted file and kept in memory only, for as long as the vault is open. A few at a time, in the
 * order in which they were asked for, and what nobody wants any more before its turn is never begun. Where there is
 * nothing to show, for whatever reason, the answer is null and stays that way: it is no error, and trying again would
 * only cost time.
 */

import { LockedError, ObscuraError, stopsTheBatch, type ByteSink } from "@obscura/crypto-core";

import { readImageHead, type ImageHead } from "./imageHead.ts";

export interface Wanted {
  path: string;
  /** From the listing, to know the file again. Another one of the same name has other ones. */
  size?: number;
  modifiedAt?: number;
  /** In pixels of the screen. The picture is cut to this shape around its middle, and never blown up. */
  width: number;
  height: number;
}

/** What this needs of a vault. */
export interface Readable {
  readStream(path: string, sink: ByteSink): Promise<void>;
}

/** Files above this are not read for the sake of a small picture. */
export const MAX_BYTES = 40 * 1024 * 1024;
/** More pixels than this are not decoded, neither in one picture nor in two at the same time: four bytes for each. */
export const MAX_PIXELS = 100_000_000;
/** All finished pictures together. The ones that were not wanted for longest go first. */
const MAX_KEPT = 64 * 1024 * 1024;
/** What a picture with holes in it is laid on: the colour of an empty tile. */
const GROUND = "#15151d";

/** A picture that somebody waits for. */
interface Order {
  wanted: Wanted;
  key: string;
  file: string;
  waiting: number;
  begun: boolean;
  done: Promise<Blob | null>;
  resolve: (picture: Blob | null) => void;
  reject: (error: unknown) => void;
}

/** This file does not get a small picture. */
class NoPicture extends Error {}

export class ThumbnailMaker {
  private readonly vault: Readable;
  private readonly atOnce: () => number;
  private readonly maxKept: number;
  private readonly orders = new Map<string, Order>();
  /** Finished ones, the one that was not wanted for longest first. */
  private readonly kept = new Map<string, Blob>();
  private bytes = 0;
  /** Files that do not get one. */
  private readonly without = new Set<string>();
  private running = 0;
  private pixels = 0;
  private forRoom: Array<() => void> = [];
  /** Those that are decrypted and being decoded or drawn. */
  private readonly drawing = new Set<Promise<unknown>>();
  private closed = false;

  /** `atOnce` says how many may be made side by side at the moment. */
  constructor(vault: Readable, atOnce: () => number = () => 2, maxKept = MAX_KEPT) {
    this.vault = vault;
    this.atOnce = atOnce;
    this.maxKept = maxKept;
  }

  /** Null when there is none to be had. Rejects when it was stopped, and when the vault is locked or not there. */
  make(wanted: Wanted, signal: AbortSignal): Promise<Blob | null> {
    const { path, size, modifiedAt, width, height } = wanted;
    const file = JSON.stringify([path, size, modifiedAt]);
    const key = `${width}x${height} ${file}`;
    if (this.closed) return Promise.reject(new LockedError());
    if (signal.aborted) return Promise.reject(new ObscuraError("Stopped."));
    if (this.without.has(file) || (size ?? 0) > MAX_BYTES) return Promise.resolve(null);
    const known = this.kept.get(key);
    if (known) {
      // To the end of the line of those that have to go.
      this.kept.delete(key);
      this.kept.set(key, known);
      return Promise.resolve(known);
    }

    const order = this.orders.get(key) ?? newOrder(wanted, key, file);
    this.orders.set(key, order);
    order.waiting++;
    return new Promise((resolve, reject) => {
      const stop = () => {
        if (--order.waiting === 0 && !order.begun) this.orders.delete(key);
        reject(new ObscuraError("Stopped."));
      };
      signal.addEventListener("abort", stop, { once: true });
      order.done.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
      this.next();
    });
  }

  /**
   * Forget everything. Resolves when the pictures that are being drawn at the moment are gone as well, which takes a few
   * hundredths of a second. What is still being read, over a slow connection perhaps, is not waited for: it stops with
   * the next part that comes in.
   */
  async close(): Promise<void> {
    this.closed = true;
    for (const order of this.orders.values()) order.reject(new LockedError());
    this.orders.clear();
    this.kept.clear();
    this.without.clear();
    this.bytes = 0;
    await Promise.allSettled(this.drawing);
  }

  /** How much is kept at the moment. */
  get size(): { pictures: number; bytes: number } {
    return { pictures: this.kept.size, bytes: this.bytes };
  }

  private next(): void {
    for (const order of this.orders.values()) {
      if (this.running >= this.atOnce()) return;
      if (order.begun) continue;
      order.begun = true;
      this.running++;
      void this.fill(order);
    }
  }

  private async fill(order: Order): Promise<void> {
    try {
      const picture = await this.draw(order.wanted);
      if (this.closed) throw new LockedError();
      if (picture) this.keep(order.key, picture);
      else this.without.add(order.file);
      order.resolve(picture);
    } catch (error) {
      order.reject(error);
    } finally {
      this.running--;
      this.orders.delete(order.key);
      this.next();
    }
  }

  private keep(key: string, picture: Blob): void {
    this.kept.set(key, picture);
    this.bytes += picture.size;
    for (const [oldest, { size }] of this.kept) {
      if (this.bytes <= this.maxKept) return;
      this.kept.delete(oldest);
      this.bytes -= size;
    }
  }

  private async draw(wanted: Wanted): Promise<Blob | null> {
    try {
      const { bytes, head } = await this.read(wanted);
      const drawn = this.shrink(bytes, head, wanted);
      this.drawing.add(drawn);
      return await drawn.finally(() => this.drawing.delete(drawn));
    } catch (error) {
      if (stopsTheBatch(error)) throw error;
      return null; // damaged, too large, or something that this browser does not know
    }
  }

  /** The whole file, unless its first bytes say that it is of no use. */
  private async read({ path, size }: Wanted): Promise<{ bytes: Uint8Array<ArrayBuffer>; head: ImageHead }> {
    let bytes = new Uint8Array(size ?? 1024 * 1024);
    let length = 0;
    let head: ReturnType<typeof readImageHead> = "more";
    await this.vault.readStream(path, (part) => {
      if (this.closed || length + part.length > MAX_BYTES) throw new NoPicture();
      if (length + part.length > bytes.length) {
        const larger = new Uint8Array(2 * (length + part.length));
        larger.set(bytes.subarray(0, length));
        bytes = larger;
      }
      bytes.set(part, length);
      length += part.length;
      if (head !== "more") return;
      head = readImageHead(bytes.subarray(0, length));
      if (head === null || (head !== "more" && head.width * head.height > MAX_PIXELS)) throw new NoPicture();
    });
    if (head === "more" || head === null) throw new NoPicture();
    return { bytes: bytes.subarray(0, length), head };
  }

  private async shrink(bytes: Uint8Array<ArrayBuffer>, head: ImageHead, { width, height }: Wanted): Promise<Blob> {
    const shown = head.onItsSide ? { width: head.height, height: head.width } : head;
    const scale = Math.min(1, Math.max(width / shown.width, height / shown.height));
    const image = await this.decode(bytes, head, scale);
    try {
      if (this.closed) throw new LockedError();
      // A picture that is smaller than its tile stays as it is. The page can make it larger as well as this can.
      const over = Math.max(1, width / image.width, height / image.height);
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(width / over)), Math.max(1, Math.round(height / over)));
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) throw new NoPicture();
      const fit = Math.max(canvas.width / image.width, canvas.height / image.height);
      const [w, h] = [image.width * fit, image.height * fit];
      context.fillStyle = GROUND;
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.imageSmoothingQuality = "medium";
      context.drawImage(image.source, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
      return await canvas.convertToBlob({ type: "image/jpeg", quality: 0.82 });
    } finally {
      image.close();
    }
  }

  /**
   * Decode, as small as possible.
   *
   * A JPEG can be decoded in eighths of its size, which takes a fraction of the time and of the memory. Only ImageDecoder
   * can do that, and only where it says which way up a picture is. Everything else is decoded in full by the browser
   * and made small afterwards, whatever size it is asked for.
   */
  private async decode(
    bytes: Uint8Array<ArrayBuffer>,
    head: ImageHead,
    scale: number,
  ): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
    if (head.type === "image/jpeg" && typeof ImageDecoder === "function" && "rotation" in VideoFrame.prototype) {
      const eighths = Math.max(1, Math.ceil(scale * 8));
      const [desiredWidth, desiredHeight] = [Math.ceil((head.width * eighths) / 8), Math.ceil((head.height * eighths) / 8)];
      return this.withRoom(desiredWidth * desiredHeight, async () => {
        const decoder = new ImageDecoder({ data: bytes, type: head.type, desiredWidth, desiredHeight });
        try {
          const { image } = await decoder.decode();
          return { source: image, width: image.displayWidth, height: image.displayHeight, close: () => image.close() };
        } finally {
          decoder.close();
        }
      });
    }
    return this.withRoom(head.width * head.height, async () => {
      const resizeWidth = Math.ceil((head.onItsSide ? head.height : head.width) * scale);
      const bitmap = await createImageBitmap(new Blob([bytes], { type: head.type }), { resizeWidth, resizeQuality: "medium" });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    });
  }

  /** Decode when there is room for so many pixels beside what is being decoded at the moment. */
  private async withRoom<T>(pixels: number, decode: () => Promise<T>): Promise<T> {
    while (this.pixels > 0 && this.pixels + pixels > MAX_PIXELS) await new Promise<void>((go) => this.forRoom.push(go));
    if (this.closed) throw new LockedError();
    this.pixels += pixels;
    try {
      return await decode();
    } finally {
      this.pixels -= pixels;
      for (const go of this.forRoom.splice(0)) go();
    }
  }
}

function newOrder(wanted: Wanted, key: string, file: string): Order {
  let resolve!: Order["resolve"];
  let reject!: Order["reject"];
  const done = new Promise<Blob | null>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  done.catch(() => {}); // whoever wanted it may have gone
  return { wanted, key, file, waiting: 0, begun: false, done, resolve, reject };
}
