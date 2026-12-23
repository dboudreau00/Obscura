/** What backend.test.ts works with, inside the browser. Bundled by the test. */

import * as core from "@obscura/crypto-core";

import { HandleBackend, PathTooLongError } from "../src/handleBackend.ts";
import { VaultClient } from "../src/vaultClient.ts";

const folder = async (name: string): Promise<FileSystemDirectoryHandle> =>
  (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true });

const tools = {
  core,
  VaultClient,
  HandleBackend,
  PathTooLongError,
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
