/** What the tests below the console work with, inside the browser. Bundled by `serveTools` in tools.ts. */

import * as core from "@obscura/crypto-core";

import { HandleBackend, PathTooLongError } from "../src/handleBackend.ts";
import { ThumbnailMaker } from "../src/thumbnails.ts";
import { VaultClient } from "../src/vaultClient.ts";

const folder = async (name: string): Promise<FileSystemDirectoryHandle> =>
  (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true });

const tools = {
  core,
  VaultClient,
  HandleBackend,
  PathTooLongError,
  ThumbnailMaker,
  folder,
  backend: async (name: string, kind: "folder" | "browser" = "browser") => new HandleBackend(kind, await folder(name)),
  /** Everything that is really there, leftovers included, with sizes. */
  async files(name: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: FileSystemDirectoryHandle, at: string): Promise<void> => {
      for await (const [entry, handle] of dir.entries()) {
        if (handle.kind === "directory") await walk(handle as FileSystemDirectoryHandle, `${at}${entry}/`);
        else out.push(`${at}${entry} ${(await (handle as FileSystemFileHandle).getFile()).size}`);
      }
    };
    await walk(await folder(name), "");
    return out.sort();
  },
  bytes: (size: number, seed = 1): Uint8Array<ArrayBuffer> => Uint8Array.from({ length: size }, (_, i) => (i * 31 + seed) & 0xff),
  same: (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]),
  /** A picture with another colour in each quarter: red and green above, blue and yellow below. */
  async quarters(width: number, height: number, type = "image/jpeg"): Promise<Uint8Array<ArrayBuffer>> {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d")!;
    for (const [i, colour] of ["#ff0000", "#00ff00", "#0000ff", "#ffff00"].entries()) {
      context.fillStyle = colour;
      context.fillRect(((i % 2) * width) / 2, ((i >> 1) * height) / 2, width / 2, height / 2);
    }
    return new Uint8Array(await (await canvas.convertToBlob({ type, quality: 0.95 })).arrayBuffer());
  },
  /** The same JPEG with a note of how the camera was held. */
  turned(jpeg: Uint8Array, orientation: number): Uint8Array<ArrayBuffer> {
    const note = [0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0];
    return new Uint8Array([...jpeg.subarray(0, 2), ...note, ...jpeg.subarray(2)]);
  },
  /** How large a picture is, and the letter of the colour in each of its corners. */
  async corners(picture: Blob): Promise<string> {
    const bitmap = await createImageBitmap(picture);
    const { width, height } = bitmap;
    const context = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;
    context.drawImage(bitmap, 0, 0);
    const letter = (x: number, y: number) => {
      const [r, g, b] = context.getImageData(x, y, 1, 1).data as unknown as [number, number, number];
      return r > 128 ? (g > 128 ? "Y" : "R") : g > 128 ? "G" : b > 128 ? "B" : "-";
    };
    const [left, right, top, bottom] = [width >> 3, width - 1 - (width >> 3), height >> 3, height - 1 - (height >> 3)];
    return `${width}x${height} ${letter(left, top)}${letter(right, top)}${letter(left, bottom)}${letter(right, bottom)}`;
  },
  /** The name of what a promise fails with. */
  failure: (work: Promise<unknown>): Promise<string> =>
    work.then(
      () => "nothing",
      (error: Error & { code?: string }) => error.code ?? error.name,
    ),
};

declare global {
  // eslint-disable-next-line no-var
  var t: typeof tools;
}
globalThis.t = tools;
