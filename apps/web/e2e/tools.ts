/** A page with the storage, the pictures and the worker's client on it, for the tests that look below the console. */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { BrowserContext, Page } from "playwright-core";
import { build } from "vite";

import { startServer, tempDir } from "./harness.ts";

/** Answers its address. */
export async function serveTools(): Promise<string> {
  const root = tempDir();
  await build({
    configFile: false,
    logLevel: "error",
    build: {
      outDir: root,
      emptyOutDir: false,
      minify: false,
      lib: { entry: fileURLToPath(new URL("./backend-page.ts", import.meta.url)), formats: ["es"], fileName: "page" },
    },
  });
  writeFileSync(join(root, "index.html"), `<!doctype html><title>storage</title><link rel="icon" href="data:," /><script type="module" src="/page.js"></script>`);
  return startServer({}, root);
}

/** A tab in which `t` is there. */
export async function toolsTab(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto("/");
  await page.waitForFunction(() => "t" in window);
  return page;
}
