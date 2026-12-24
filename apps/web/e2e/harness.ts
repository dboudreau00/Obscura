/**
 * The real thing for the tests in this folder: the real server, serving the production build under its real
 * content policy, and an installed Chrome without a window.
 *
 * Build first: these tests look at `dist`, and `npm run e2e` does not build it.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, afterEach } from "node:test";
import { deflateSync } from "node:zlib";

import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

const web = fileURLToPath(new URL("..", import.meta.url));
const server = fileURLToPath(new URL("../../server/src/index.ts", import.meta.url));

/** Undone in reverse order when the test file ends, whatever happened in it. */
const cleanups: Array<() => unknown> = [];
after(async () => {
  // With a limit each: a browser that does not want to close must not keep the tests from ending.
  const limit = () => new Promise((resolve) => setTimeout(resolve, 10_000).unref());
  for (const undo of cleanups.reverse()) await Promise.race([undo(), limit()]);
});

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "obscura-e2e-"));
  cleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Virus scanners like to hold on to browser profiles. It is in the temp folder either way.
    }
  });
  return dir;
}

/** Write a file for a test and answer its path. */
export function fileIn(dir: string, name: string, data: string | Uint8Array): string {
  const path = join(dir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  return path;
}

/** A real picture of one colour, so that the browser has something to decode. */
export function png(red: number): Buffer {
  const crc = (data: Buffer): number => {
    let c = ~0;
    for (const byte of data) {
      c ^= byte;
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    }
    return ~c >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const header = Buffer.from([0, 0, 0, 40, 0, 0, 0, 30, 8, 2, 0, 0, 0]);
  const line = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: 40 }, () => Buffer.from([red, 120, 40])))]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: 30 }, () => line)));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
}

/** A free port, from `OBSCURA_E2E_PORTS` (such as 18787-18799) where only some may be used. */
async function freePort(): Promise<number> {
  const [from, to] = (process.env.OBSCURA_E2E_PORTS ?? "0-0").split("-").map(Number) as [number, number];
  const start = from + ((process.pid * 7) % (to - from + 1));
  for (let i = 0; i <= to - from; i++) {
    const wanted = from === 0 ? 0 : from + ((start - from + i) % (to - from + 1));
    const got = await new Promise<number | null>((resolve) => {
      const probe = createServer();
      probe.on("error", () => resolve(null));
      // On all addresses, like the server. A port can be free on one of them and taken on another.
      probe.listen(wanted, () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => resolve(port));
      });
    });
    if (got !== null) return got;
  }
  throw new Error(`no free port in ${process.env.OBSCURA_E2E_PORTS}`);
}

/** The Obscura server with the console in `root`, by default the production build. Answers its address. */
export async function startServer(env: Record<string, string> = {}, root = join(web, "dist")): Promise<string> {
  assert.ok(existsSync(join(root, "index.html")), "build the console first: npm run build");
  // Two test files can be handed the same free port at the same time. The server that comes second ends at once,
  // and gets another try. That is also why its own word is what counts, and not an answer from that port.
  for (let attempt = 1; attempt <= 5; attempt++) {
    const port = await freePort();
    const base = `http://localhost:${port}`;
    const child = spawn(process.execPath, [server], {
      env: { ...process.env, PORT: String(port), OBSCURA_DB: ":memory:", OBSCURA_STATIC_DIR: root, OBSCURA_ORIGIN: base, OBSCURA_LOG_LEVEL: "info", ...env },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    cleanups.push(() => {
      child.kill();
      return exited;
    });
    const started = new Promise<boolean>((resolve) => {
      createInterface(child.stdout).on("line", (line) => line.includes("is listening on port") && resolve(true));
      void exited.then(() => resolve(false));
    });
    if (await started) return base;
  }
  throw new Error("the server did not start");
}

const options = {
  headless: true,
  // `channel` finds an installed Chrome on every system. CHROME_PATH is for one that is somewhere else.
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
};
const view = { viewport: { width: 1280, height: 900 }, reducedMotion: "reduce", acceptDownloads: true } as const;

let browser: Promise<Browser> | null = null;
const contexts = new Set<BrowserContext>();

// Where a test left its pages when it failed, as pictures. Every test makes its own profiles, so whatever is
// still open afterwards goes.
let shot = 0;
afterEach(async (test) => {
  const { name, passed } = test as unknown as { name: string; passed: boolean };
  const pages = [...contexts].flatMap((context) => context.pages());
  if (!passed && process.env.OBSCURA_E2E_SHOTS) {
    for (const page of pages) {
      const file = `${name.replace(/[^a-z0-9]+/gi, "-").slice(0, 60)}-${++shot}.png`;
      await page.screenshot({ path: join(process.env.OBSCURA_E2E_SHOTS, file) }).catch(() => {});
    }
  }
  for (const context of contexts) await context.close().catch(() => {});
  contexts.clear();
});

/** A fresh browser profile that is gone when it is closed. Tabs opened in it share their storage. */
export async function newProfile(base: string, more: object = {}): Promise<BrowserContext> {
  browser ??= chromium.launch(options).then((started) => {
    cleanups.push(() => started.close());
    return started;
  });
  const context = watched(await (await browser).newContext({ ...view, baseURL: base, ...more }));
  contexts.add(context);
  return context;
}

/** A profile on disk, for what has to survive a restart of the browser. Close it yourself. */
export async function savedProfile(base: string, dir: string): Promise<BrowserContext> {
  const context = watched(await chromium.launchPersistentContext(dir, { ...options, ...view, baseURL: base }));
  cleanups.push(() => context.close());
  return context;
}

/** What the browser complained about. A test that ends with something in here has failed. */
export const complaints: string[] = [];

function watched(context: BrowserContext): BrowserContext {
  // Generous, because it only costs time when something is wrong, and a busy machine takes seconds for a click.
  context.setDefaultTimeout(30_000);
  context.on("page", (page) => {
    page.on("pageerror", (error) => complaints.push(`page: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error" || message.type() === "warning") complaints.push(`console: ${message.text()}`);
    });
  });
  return context;
}

// ── the console ───────────────────────────────────────────────────────────────

export const PASSWORD = "correct horse battery";

export async function openConsole(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto("/");
  await page.locator(".splash").waitFor({ state: "detached" });
  return page;
}

// The helpers below bring their tab to the front first. Chrome passes clicks on to a tab in the background as well, but
// takes seconds for each of them, and a test with two tabs has one of them there all the time.

export const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, ...(typeof name === "string" ? { exact: true } : {}) });

/** Write the phrase down and pass the quiz. Answers the phrase. */
export async function passPhrase(page: Page): Promise<string> {
  await button(page, "Show the phrase").click();
  const words = await page.locator(".phrase-word .word").allInnerTexts();
  assert.equal(words.length, 24);
  await button(page, "I have written it down").click();
  for (const field of await page.locator(".phrase-word.quiz").all()) {
    const position = Number(await field.locator(".n").innerText());
    await field.locator("input").fill(words[position - 1] as string);
  }
  await button(page, "Check").click();
  await button(page, "Open the vault").click();
  return words.join(" ");
}

export async function createVault(page: Page, password = PASSWORD): Promise<string> {
  await page.getByLabel("Password for the new vault").fill(password);
  await page.getByLabel("The same again").fill(password);
  await button(page, "Create vault").click();
  const phrase = await passPhrase(page);
  await page.getByText("This folder is empty").waitFor();
  return phrase;
}

export async function unlock(page: Page, password = PASSWORD): Promise<void> {
  await page.bringToFront();
  await page.getByLabel("Password", { exact: true }).fill(password);
  await button(page, "Unlock").click();
  await button(page, "Lock").waitFor();
  await page.locator("[aria-busy=false]").waitFor(); // the files are on the screen
}

export async function lock(page: Page): Promise<void> {
  await page.bringToFront();
  await button(page, "Lock").click();
  await page.getByRole("heading", { name: "Obscura" }).waitFor();
}

/** Choose files with the button and wait for what the console says about them. */
export async function upload(page: Page, paths: string | string[], expected = /^Stored /): Promise<string> {
  const told = page.locator(".toast span").filter({ hasText: expected });
  const before = await told.count();
  await page.getByLabel("Upload files").setInputFiles(paths);
  await told.nth(before).waitFor();
  return told.nth(before).innerText();
}

/**
 * Pick a folder. Chrome opens no file dialog in a window of less than 400 by 300 any more, not even for a test, and no
 * window of its own can be that small. So a page as narrow as a phone is wide enough for that moment.
 */
export async function uploadFolder(page: Page, folder: string): Promise<void> {
  const size = page.viewportSize();
  const isTooSmall = size !== null && (size.width < 400 || size.height < 300);
  if (isTooSmall) await page.setViewportSize({ width: Math.max(size.width, 500), height: Math.max(size.height, 400) });
  await page.getByLabel("Upload folder").setInputFiles(folder);
  if (isTooSmall) await page.setViewportSize(size);
}

/** Names in the folder that is showing. */
export const names = (page: Page) => page.locator(".entries .label").allInnerTexts();

/** The names that should be there, once the page has caught up. */
export async function expectNames(page: Page, wanted: string[]): Promise<void> {
  await page
    .waitForFunction(
      (wanted) => JSON.stringify([...document.querySelectorAll(".entries .label")].map((label) => label.textContent)) === JSON.stringify(wanted),
      wanted,
    )
    .catch(() => {});
  assert.deepEqual(await names(page), wanted);
}

export async function dismissToasts(page: Page): Promise<void> {
  for (const toast of await page.getByRole("button", { name: "Dismiss" }).all()) await toast.click().catch(() => {});
  await page.waitForFunction(() => !document.querySelector(".toast"));
}

export const row = (page: Page, name: string) => page.locator(".entries li").filter({ has: page.locator(".label", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });

/** Click on a name in the list. A photo has the same name once more among the latest ones. */
export async function open(page: Page, name: string): Promise<void> {
  await page.bringToFront();
  await row(page, name).getByRole("button", { name, exact: true }).click();
}

/** Something from the ⋯ menu of a row. */
export async function rowAction(page: Page, name: string, action: string): Promise<void> {
  await page.bringToFront();
  await button(page, `Actions for ${name}`).click();
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

/** Go on with Tab until the wanted thing has the focus. */
export async function tabTo(page: Page, name: RegExp): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const at = await page.evaluate(() => {
      const element = document.activeElement as HTMLInputElement | null;
      if (element === document.body) return "";
      return `${element?.getAttribute("aria-label") ?? ""} ${element?.labels?.[0]?.textContent ?? ""} ${element?.textContent ?? ""}`;
    });
    if (name.test(at)) return;
    await page.keyboard.press("Tab");
  }
  assert.fail(`Tab never reached ${name}`);
}

/** To another page of the vault, with the menu at the side or, in a narrow window, the one on top. */
export async function goTo(page: Page, name: string): Promise<void> {
  await page.bringToFront();
  if ((page.viewportSize()?.width ?? 1280) >= 900) return page.getByRole("navigation", { name: "Pages" }).getByRole("button", { name, exact: true }).click();
  await button(page, "Menu").click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

/**
 * Keep the vault busy, as another tab would, so that the order of things is not left to chance. Once this resolves
 * nothing gets in, and what it answers lets go again. `shared` only keeps out what changes keys and folders.
 */
export async function holdVault(page: Page, mode: "exclusive" | "shared" = "exclusive"): Promise<() => Promise<void>> {
  await page.evaluate(async (mode) => {
    const [{ vaultId }] = JSON.parse(localStorage.getItem("obscura.buckets.v1")!).buckets;
    await new Promise<void>((held) => {
      void navigator.locks.request(`obscura:vault:${vaultId}`, { mode }, () => {
        held();
        return new Promise((release) => Object.assign(window, { release }));
      });
    });
  }, mode);
  return () => page.evaluate(() => (window as unknown as { release: () => void }).release());
}

const axe = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

/** Buttons that can hardly be read while the mouse is on them. axe sees a page at rest, and gives up on gradients. */
export async function unreadableUnderMouse(page: Page, within = page.locator("body")): Promise<string[]> {
  const problems: string[] = [];
  // Without the one that only a keyboard gets to.
  for (const target of await within.locator("button:enabled:not(.skip), .filebutton").filter({ visible: true }).all()) {
    await target.hover();
    const contrast = await target.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
      type Colour = [number, number, number, number];
      const colours = (css: string) =>
        [...css.matchAll(/rgba?\(([^)]+)\)/g)].map((match) => {
          const [r, g, b, alpha = 1] = match[1]!.split(/[\s,/]+/).map(Number) as Colour;
          return [r, g, b, alpha] as Colour;
        });
      const over = ([r, g, b, a]: Colour, below: Colour): Colour => [r * a + below[0] * (1 - a), g * a + below[1] * (1 - a), b * a + below[2] * (1 - a), 1];
      const light = (colour: Colour) => {
        const [r, g, b] = colour.slice(0, 3).map((part) => (part / 255 <= 0.04045 ? part / 255 / 12.92 : ((part / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      // What is behind the text, from the page up to the button. A gradient counts with every colour in it.
      const parents: Element[] = [];
      for (let at: Element | null = element; at; at = at.parentElement) parents.unshift(at);
      let behind: Colour[] = [[0, 0, 0, 1]];
      for (const parent of parents) {
        const { backgroundColor, backgroundImage } = getComputedStyle(parent);
        for (const layer of [colours(backgroundColor), colours(backgroundImage)]) {
          if (layer.length === 0) continue;
          behind = layer.flatMap((colour) => behind.map((below) => over(colour, below)));
          behind.sort((a, b) => light(a) - light(b));
          behind = [behind[0]!, behind.at(-1)!];
        }
      }
      const text = colours(getComputedStyle(element).color)[0]!;
      return Math.min(...behind.map((below) => {
        const [dark, bright] = [light(over(text, below)), light(below)].sort((a, b) => a - b) as [number, number];
        return (bright + 0.05) / (dark + 0.05);
      }));
    });
    if (contrast < 4.5) problems.push(`"${await target.innerText()}" has a contrast of ${contrast.toFixed(1)} under the mouse`);
  }
  return problems;
}

/** What axe finds serious or critical on the page as it is now. */
export async function accessibilityProblems(page: Page): Promise<string[]> {
  await page.evaluate(axe);
  return page.evaluate(async () => {
    const { violations } = await (window as unknown as { axe: { run: () => Promise<{ violations: Array<{ id: string; impact: string; nodes: Array<{ target: string[] }> }> }> } }).axe.run();
    return violations
      .filter(({ impact }) => impact === "serious" || impact === "critical")
      .map(({ id, nodes }) => `${id}: ${nodes.map((node) => node.target.join(" ")).join(", ")}`);
  });
}
