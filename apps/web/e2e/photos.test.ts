/** The latest photos, the pages of photos and documents, picking several files, and hiding what others should not see. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, it } from "node:test";

import type { BrowserContext, Locator, Page } from "playwright-core";

import { ZipReader, bytesSource } from "@obscura/crypto-core";

import {
  accessibilityProblems,
  button,
  complaints,
  createVault,
  dismissToasts,
  expectNames,
  fileIn,
  goTo,
  holdVault,
  lock,
  names,
  newProfile,
  open,
  openConsole,
  png,
  row,
  rowAction,
  startServer,
  tabTo,
  tempDir,
  unlock,
  unreadableUnderMouse,
  upload,
} from "./harness.ts";

let base = "";
const dir = tempDir();
before(async () => {
  base = await startServer();
});

/**
 * Counts the pictures that the page has made addresses for, and knows those that it has not taken back, also at the
 * moment in which it asks the worker to lock.
 */
const watchPictures = (context: BrowserContext) =>
  context.addInitScript(() => {
    const pictures = { made: 0, live: new Set<string>(), whenLocking: -1 };
    Object.assign(window, { pictures });
    const { postMessage } = Worker.prototype;
    Worker.prototype.postMessage = function (message: { name: string }, ...rest: unknown[]) {
      if (message.name === "lock") pictures.whenLocking = pictures.live.size;
      return postMessage.call(this, message, ...(rest as []));
    };
    const { createObjectURL, revokeObjectURL } = URL;
    URL.createObjectURL = (blob: Blob) => {
      const url = createObjectURL.call(URL, blob);
      pictures.made++;
      pictures.live.add(url);
      return url;
    };
    URL.revokeObjectURL = (url: string) => {
      pictures.live.delete(url);
      revokeObjectURL.call(URL, url);
    };
  });
type Watched = { pictures: { made: number; live: Set<string>; whenLocking: number } };
const pictures = (page: Page) =>
  page.evaluate(() => {
    const { made, live, whenLocking } = (window as unknown as Watched).pictures;
    return { made, live: live.size, whenLocking };
  });

async function withVault(options: object = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newProfile(base, options);
  await watchPictures(context);
  const page = await openConsole(context);
  await button(page, /^This browser/).click();
  await createVault(page);
  return { context, page };
}

let colour = 0;
const photo = (name: string) => fileIn(dir, name, png((colour += 37) % 256));
/** The names on the tiles, in their order. */
const tiles = (page: Page) => page.locator(".tile .label").allInnerTexts();
async function expectTiles(page: Page, wanted: string[]): Promise<void> {
  await page
    .waitForFunction((wanted) => JSON.stringify([...document.querySelectorAll(".tile .label")].map((label) => label.textContent)) === JSON.stringify(wanted), wanted)
    .catch(() => {});
  assert.deepEqual(await tiles(page), wanted);
}
const tile = (page: Page, name: string) => page.locator(".tile").filter({ has: page.getByText(name, { exact: true }) });
const tick = (page: Page, name: string) => row(page, name).getByRole("checkbox");
const bar = (page: Page) => page.getByRole("group", { name: "Selection" });
async function rename(page: Page, name: string, next: string): Promise<void> {
  await rowAction(page, name, "Rename");
  await page.getByLabel("Name", { exact: true }).fill(next);
  await page.keyboard.press("Enter");
  await page.getByRole("dialog").waitFor({ state: "detached" });
}
async function newFolder(page: Page, name: string): Promise<void> {
  await button(page, "New folder").click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.keyboard.press("Enter");
  await row(page, name).waitFor();
}

describe("the latest photos", () => {
  it("are the newest of the whole vault, whatever happens to them", async () => {
    const { page } = await withVault();
    for (const name of ["Trip/2024/old.jpg", "Trip/plan.pdf"]) photo(name);
    await page.getByLabel("Upload folder").setInputFiles(join(dir, "Trip"));
    await page.getByText("Stored 2 files.").waitFor();
    await upload(page, [photo("beach.jpg")]);
    await upload(page, [photo("newest.jpg"), fileIn(dir, "clip.mp4", "a film"), fileIn(dir, "note.txt", "x")]);
    await expectTiles(page, ["newest.jpg", "beach.jpg", "old.jpg"]);
    await tile(page, "newest.jpg").locator("img").waitFor();
    const [large, small] = await Promise.all([0, 1].map((i) => page.locator(".tile").nth(i).boundingBox()));
    assert.ok(large!.width > small!.width * 1.5, "the newest one is the large one");

    // Gone with the file, and back with it.
    await rowAction(page, "newest.jpg", "Delete");
    await expectTiles(page, ["beach.jpg", "old.jpg"]);
    await button(page, "Undo").click();
    await tile(page, "newest.jpg").waitFor();
    assert.equal((await tiles(page)).length, 3);
    await rename(page, "newest.jpg", "named.jpg");
    await tile(page, "named.jpg").waitFor();
    assert.equal((await tiles(page)).length, 3);

    // They belong to the first page, not to a folder and not to what was searched for.
    await page.getByLabel("Search the vault").fill("old");
    await expectNames(page, ["old.jpg"]);
    assert.equal(await page.locator(".latest").count(), 0);
    await page.getByLabel("Search the vault").fill("");
    await page.locator(".latest").waitFor();
    await open(page, "Trip");
    await expectNames(page, ["2024", "plan.pdf"]);
    assert.equal(await page.locator(".latest").count(), 0);
    await button(page, "All files").click();
    await button(page, "View all").click();
    await page.getByRole("heading", { name: "Photos", exact: true }).waitFor();
  });

  it("follow what another tab stores", async () => {
    const { context, page } = await withVault();
    await upload(page, photo("mine.png"));
    await tile(page, "mine.png").waitFor();
    // In this tab a minute passes in half a second, and only in its worker.
    const other = await context.newPage();
    await other.route(/worker.*\.js/, async (route) => {
      const response = await route.fetch();
      const quick = "{ const now = performance.now.bind(performance); performance.now = () => now() * 120; }\n";
      await route.fulfill({ response, body: quick + (await response.text()) });
    });
    await other.goto("/");
    await other.locator(".splash").waitFor({ state: "detached" });
    await unlock(other);
    await expectTiles(other, ["mine.png"]);
    await other.waitForTimeout(600); // the minute after which it looks again

    await page.bringToFront();
    await upload(page, photo("theirs.png"));
    await other.bringToFront();
    await goTo(other, "Photos");
    // Without any other click: what it knew comes first, and then the news.
    await expectTiles(other, ["theirs.png", "mine.png"]);
    await other.close();
  });

  it("open as pictures, with the arrow keys from one to the next", async () => {
    const { page } = await withVault();
    await upload(page, ["1.png", "2.png", "3.png"].map(photo));
    await expectTiles(page, ["3.png", "2.png", "1.png"]);
    await tile(page, "2.png").getByRole("button").click();
    await page.getByRole("img", { name: "2.png" }).waitFor();
    await page.keyboard.press("ArrowRight");
    await page.getByRole("img", { name: "1.png" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "detached" });
  });

  it("leave no hole where there are none, and none are asked for before the files are on the screen", async () => {
    const { context, page } = await withVault();
    await upload(page, fileIn(dir, "a.txt", "a"));
    await newFolder(page, "Empty");
    await page.locator(".details", { hasText: "0 files" }).waitFor(); // the whole vault has been looked through
    assert.equal(await page.locator(".latest").count(), 0);
    assert.equal(await page.getByText("Latest photos").count(), 0);

    await context.addInitScript(() => {
      const asked: string[] = [];
      Object.assign(window, { asked });
      const { postMessage } = Worker.prototype;
      Worker.prototype.postMessage = function (message: { name: string }, ...rest: unknown[]) {
        asked.push(`${message.name} ${document.querySelectorAll(".entries li").length}`);
        return postMessage.call(this, message, ...(rest as []));
      };
    });
    await page.reload();
    await unlock(page);
    await page.locator(".details", { hasText: "0 files" }).waitFor();
    const asked = await page.evaluate(() => (window as unknown as { asked: string[] }).asked);
    assert.deepEqual(asked.filter((call) => /^(list|latest|counts|photos|documents)/.test(call)), ["list 0", "latest 2", "counts 2"]);
  });

  it("have a sign where there is no picture to be had, and that is no error", async () => {
    const { page } = await withVault();
    await upload(page, [fileIn(dir, "broken.jpg", "not a picture"), photo("whole.png")]);
    await tile(page, "whole.png").locator("img").waitFor();
    await tile(page, "broken.jpg").locator("svg").waitFor();
    assert.equal(await page.locator(".film img").count(), 1);
    assert.equal(await page.getByRole("alert").count(), 0);
  });
});

describe("the pages of photos and documents", () => {
  it("show every photo by month, and every other file with its folder", async () => {
    const { page } = await withVault();
    for (const name of ["Library/2019/01/snow.jpg", "Library/2024/02/a.jpg", "Library/2024/02/b.jpg", "Library/2024/02/film.mov"]) photo(name);
    fileIn(dir, "Library/Papers/Lease.pdf", "a lease");
    fileIn(dir, "Library/Papers/drawing.svg", "<svg/>");
    await page.getByLabel("Upload folder").setInputFiles(join(dir, "Library"));
    await page.getByText("Stored 6 files.").waitFor();
    await upload(page, [photo("today.png"), fileIn(dir, "letter.txt", "Dear Alice")]);

    await goTo(page, "Photos");
    await page.locator(".tile").first().waitFor();
    const month = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric" });
    assert.deepEqual(await page.getByRole("heading", { level: 2 }).allInnerTexts(), [month.format(new Date()), "February 2024", "January 2019"]);
    const shown = await tiles(page);
    assert.deepEqual([shown[0], [...shown.slice(1, 4)].sort(), shown[4]], ["today.png", ["a.jpg", "b.jpg", "film.mov"], "snow.jpg"]);
    await tile(page, "film.mov").locator("svg").waitFor();
    // From one month into the next.
    await tile(page, "today.png").getByRole("button").click();
    await page.getByRole("img", { name: "today.png" }).waitFor();
    for (const name of [...shown.slice(1, 4).filter((name) => name !== "film.mov"), "snow.jpg"]) {
      await page.keyboard.press("ArrowRight");
      await page.getByRole("img", { name }).waitFor();
    }
    await page.keyboard.press("Escape");

    await goTo(page, "Documents");
    await row(page, "letter.txt").waitFor();
    assert.deepEqual([(await names(page))[0], (await names(page)).slice(1).sort()], ["letter.txt", ["Lease.pdf", "drawing.svg"]]);
    assert.match(await row(page, "Lease.pdf").innerText(), /Library\/Papers/);
    assert.match(await row(page, "letter.txt").innerText(), /All files/);
    const [file] = await Promise.all([page.waitForEvent("download"), open(page, "Lease.pdf")]);
    assert.equal(readFileSync(await file.path(), "utf8"), "a lease");
    await rowAction(page, "Lease.pdf", "Delete");
    await row(page, "Lease.pdf").waitFor({ state: "detached" });
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY");
  });

  it("say so when there is nothing", async () => {
    const { page } = await withVault();
    await goTo(page, "Photos");
    await page.getByText("There are no photos in this vault.").waitFor();
    assert.equal(await page.getByRole("button", { name: "Hide photos" }).count(), 0);
    await goTo(page, "Documents");
    await page.getByText("There are no documents in this vault.").waitFor();
  });

  it("count the files in a folder with everything further down", async () => {
    const { page } = await withVault();
    for (const name of ["Deep/a.txt", "Deep/er/b.txt", "Deep/er/still/c.txt"]) fileIn(dir, name, "x");
    await page.getByLabel("Upload folder").setInputFiles(join(dir, "Deep"));
    await page.getByText("Stored 3 files.").waitFor();
    await row(page, "Deep").locator(".details", { hasText: "3 files" }).waitFor();
    await open(page, "Deep");
    await row(page, "er").locator(".details", { hasText: "2 files" }).waitFor();
    await rowAction(page, "a.txt", "Delete");
    await button(page, "All files").click();
    await row(page, "Deep").locator(".details", { hasText: "2 files" }).waitFor();
  });
});

describe("picking files", () => {
  it("offers what can be done with one, and with several", async () => {
    const { page } = await withVault();
    await upload(page, ["a.txt", "b.txt", "c.txt", "d.txt"].map((name) => fileIn(dir, name, name)));
    await upload(page, photo("e.png"));
    await newFolder(page, "Folder");
    const offered = () => bar(page).getByRole("button").allInnerTexts();
    assert.equal(await bar(page).count(), 0);

    await tick(page, "b.txt").check();
    assert.match(await bar(page).innerText(), /b\.txt[^]*5 B/);
    assert.deepEqual(await offered(), ["Select all", "Clear", "Open", "Save", "Rename", "Move", "Delete"]);
    await tick(page, "d.txt").click({ modifiers: ["Shift"] });
    await bar(page).getByText("3 files selected").waitFor();
    assert.deepEqual(await offered(), ["Select all", "Clear", "Save", "Move", "Delete"]);
    assert.equal(await tick(page, "a.txt").isChecked(), false);
    assert.equal(await page.evaluate(() => getSelection()?.toString()), "");
    await tick(page, "Folder").check();
    await bar(page).getByText("4 items selected").waitFor();
    await page.keyboard.press("Escape");
    await bar(page).waitFor({ state: "detached" });

    // The one among the latest is the same file.
    await tile(page, "e.png").getByRole("checkbox").check();
    assert.equal(await tick(page, "e.png").isChecked(), true);
    await tick(page, "c.txt").click({ modifiers: ["Shift"] });
    await bar(page).getByText("3 files selected").waitFor(); // c, d and e, as they are in the list
    await button(page, "Clear").click();
    await tick(page, "a.txt").check();
    await button(page, "Select all").click();
    await bar(page).getByText("6 items selected").waitFor();

    // In a menu or a question the key is meant for that.
    await button(page, "Actions for a.txt").click();
    await page.keyboard.press("Escape");
    await button(page, "Move").click();
    await page.getByRole("dialog").getByText("No folders in here.").waitFor(); // the only one is picked itself
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await bar(page).getByText("6 items selected").waitFor();
    await open(page, "Folder");
    await page.getByText("This folder is empty").waitFor();
    assert.equal(await bar(page).count(), 0);
  });

  it("does what was asked with all of them, and takes it back in one go", async () => {
    const { page } = await withVault();
    await upload(page, ["a.txt", "b.txt", "c.txt"].map((name) => fileIn(dir, name, name)));
    await newFolder(page, "Folder");
    await tick(page, "a.txt").check();
    await tick(page, "b.txt").check();
    await button(page, "Move").click();
    await page.getByRole("dialog", { name: "Move 2 files" }).getByRole("button", { name: "Folder" }).click();
    await page.getByRole("dialog").getByText("No folders in here.").waitFor();
    await button(page, "Move here").click();
    await page.getByText("Moved 2 files to Folder.").waitFor();
    await expectNames(page, ["Folder", "c.txt"]);

    // A folder with what is in it, and a file: that is asked first.
    await tick(page, "Folder").check();
    await tick(page, "c.txt").check();
    await button(page, "Delete").click();
    await page.getByRole("dialog", { name: "Delete 2 items?" }).getByText("The folders go, and every file in them goes to the trash.").waitFor();
    await button(page, "Move to trash").click();
    await page.getByText("Moved 2 items to the trash.").waitFor();
    await page.getByText("This folder is empty").waitFor();
    await button(page, "Undo").click();
    await page.getByText("Restored 3 files.").waitFor();
    await expectNames(page, ["Folder", "c.txt"]);

    // A folder and a file in it, as a search finds them, are the folder.
    await dismissToasts(page);
    await page.getByLabel("Search the vault").fill("o");
    await rename(page, "Folder", "Oops b.txt");
    await page.getByLabel("Search the vault").fill("b.txt");
    await expectNames(page, ["Oops b.txt", "b.txt"]);
    await tick(page, "Oops b.txt").check();
    await button(page, "Select all").click();
    await bar(page).getByText("2 items selected").waitFor();
    await button(page, "Delete").click();
    await page.getByRole("dialog", { name: "Delete “Oops b.txt”?" }).getByRole("button", { name: "Move to trash" }).click();
    await page.getByText("Moved Oops b.txt to the trash.").waitFor();
    await button(page, "Undo").click();
    await page.getByText("Restored 2 files.").waitFor();
    await rename(page, "Oops b.txt", "Folder");
    await page.getByLabel("Search the vault").fill("");
    await expectNames(page, ["Folder", "c.txt"]);

    // Files alone are not. One that is gone for good by then does not keep the others in the trash.
    await dismissToasts(page);
    await open(page, "Folder");
    await expectNames(page, ["a.txt", "b.txt"]);
    await tick(page, "a.txt").check();
    await tick(page, "b.txt").check();
    await button(page, "Delete").click();
    await page.getByText("Moved 2 files to the trash.").waitFor();
    await goTo(page, "Trash");
    await row(page, "Folder/a.txt").getByRole("button", { name: "Delete forever" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete forever" }).click();
    await row(page, "Folder/a.txt").waitFor({ state: "detached" });
    await button(page, "Undo").click();
    await page.getByText("Restored 1 file. 1 could not be restored.").waitFor();
  });

  it("goes on after one that does not work, and says which", async () => {
    const { page } = await withVault();
    await newFolder(page, "Folder");
    await open(page, "Folder");
    await page.getByText("This folder is empty").waitFor();
    await upload(page, fileIn(dir, "b.txt", "already there"));
    await button(page, "All files").click();
    await upload(page, ["a.txt", "b.txt", "c.txt"].map((name) => fileIn(dir, name, name)));
    await tick(page, "a.txt").check();
    await tick(page, "c.txt").click({ modifiers: ["Shift"] });
    await button(page, "Move").click();
    await page.getByRole("dialog").getByRole("button", { name: "Folder" }).click();
    await page.getByText("No folders in here.").waitFor();
    await button(page, "Move here").click();
    const report = page.getByRole("alert").filter({ hasText: "2 of 3 moved." });
    await report.waitFor();
    assert.match(await report.innerText(), /b\.txt\s+There is already something called "b\.txt" here\./);
    await expectNames(page, ["Folder", "b.txt"]);
    await report.getByRole("button", { name: "Close" }).click();
    await report.waitFor({ state: "detached" });
  });

  it("can be stopped, and keeps to what is done", async () => {
    const { page } = await withVault();
    await upload(page, Array.from({ length: 40 }, (_, i) => fileIn(dir, `stop/${String(i).padStart(2, "0")}.txt`, "x")));
    await tick(page, "00.txt").check();
    await button(page, "Select all").click();
    // The first one waits for its turn, somebody presses Stop, and then it goes on.
    const release = await holdVault(page);
    await button(page, "Delete").click();
    await page.getByRole("progressbar", { name: "Deleting" }).waitFor();
    await button(page, "Stop").click();
    await release();
    const report = page.getByRole("alert").filter({ hasText: "moved to the trash" });
    await report.waitFor();
    assert.match(await report.innerText(), /^1 of 40 moved to the trash\. Stopped\./);
    await page.getByText("Moved 1 file to the trash.").waitFor();
    assert.equal((await names(page)).length, 39);
  });

  it("saves several as one archive, named from where they were picked", async () => {
    const { page } = await withVault();
    for (const name of ["Archive/Papers/2025/tax.txt", "Archive/Papers/lease.txt", "Archive/note.txt", "Archive/other.txt"]) fileIn(dir, name, name);
    await page.getByLabel("Upload folder").setInputFiles(join(dir, "Archive"));
    await page.getByText("Stored 4 files.").waitFor();
    await open(page, "Archive");
    await expectNames(page, ["Papers", "note.txt", "other.txt"]);
    const saved = async () => {
      const [file] = await Promise.all([page.waitForEvent("download"), button(page, "Save").click()]);
      const zip = await ZipReader.open(bytesSource(readFileSync(await file.path())));
      return { name: file.suggestedFilename(), entries: zip.entries.map((entry) => entry.name).sort() };
    };
    await tick(page, "Papers").check();
    assert.deepEqual(await saved(), { name: "Papers.zip", entries: ["Papers/", "Papers/2025/", "Papers/2025/tax.txt", "Papers/lease.txt"] });
    await tick(page, "note.txt").check();
    const two = await saved();
    assert.match(two.name, /^obscura-files-[\d-]+\.zip$/);
    assert.deepEqual(two.entries, ["Papers/", "Papers/2025/", "Papers/2025/tax.txt", "Papers/lease.txt", "note.txt"]);

    // A folder and a file in it, as a search can find them, is the folder.
    await page.getByLabel("Search the vault").fill("a");
    await expectNames(page, ["Archive", "Papers", "lease.txt", "tax.txt"]);
    for (const name of ["Papers", "lease.txt"]) await tick(page, name).check();
    assert.deepEqual((await saved()).entries, ["Papers/", "Papers/2025/", "Papers/2025/tax.txt", "Papers/lease.txt"]);
    await button(page, "Clear").click();
    for (const name of ["tax.txt", "lease.txt"]) await tick(page, name).check();
    assert.deepEqual((await saved()).entries, ["2025/", "2025/tax.txt", "lease.txt"]);
  });
});

describe("with a finger", () => {
  it("press and hold picks, a tap opens, and scrolling does neither", async () => {
    const { context, page } = await withVault({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const session = await context.newCDPSession(page);
    const touch = async (what: Locator, ms: number, by = 0) => {
      await what.scrollIntoViewIfNeeded();
      const { x, y, width, height } = (await what.boundingBox())!;
      const at = { x: x + width / 3, y: y + height / 2 };
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
      for (let moved = 0; moved < by; moved += 20) await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: at.x, y: at.y - moved }] });
      await page.waitForTimeout(ms);
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    // The photos in a folder, so that they are not in the list on the first page as well.
    for (const name of ["1.png", "2.png", "3.png"]) photo(`Pictures/${name}`);
    await page.getByLabel("Upload folder").setInputFiles(join(dir, "Pictures"));
    await page.getByText("Stored 3 files.").waitFor();
    await upload(page, Array.from({ length: 12 }, (_, i) => fileIn(dir, `finger/${i}.txt`, "x")));
    await dismissToasts(page);

    await goTo(page, "Photos");
    await touch(tile(page, "2.png"), 700);
    await bar(page).getByText("2.png").waitFor();
    await touch(tile(page, "1.png"), 700);
    await bar(page).getByText("2 files selected").waitFor();
    await touch(tile(page, "1.png"), 700);
    await bar(page).getByText("2.png").waitFor();
    await tile(page, "3.png").getByRole("checkbox").tap();
    await bar(page).getByText("2 files selected").waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0);
    await button(page, "Clear").tap();
    await touch(tile(page, "3.png"), 30);
    await page.getByRole("img", { name: "3.png" }).waitFor();
    await button(page, "Close").tap();

    await goTo(page, "Files");
    // One of the photos, and there are boxes in the lists as well.
    const box = () => row(page, "3.txt").locator(".tick").evaluate((tick) => [getComputedStyle(tick).opacity, getComputedStyle(tick).pointerEvents]);
    assert.deepEqual(await box(), ["0", "none"]);
    await touch(tile(page, "1.png"), 700);
    await bar(page).getByText("1.png").waitFor();
    assert.deepEqual(await box(), ["1", "auto"]);
    await button(page, "Clear").tap();

    await touch(row(page, "3.txt").getByRole("button", { name: "3.txt", exact: true }), 700, 200);
    await page.waitForTimeout(100);
    assert.equal(await bar(page).count(), 0);
    await touch(row(page, "3.txt").getByRole("button", { name: "3.txt", exact: true }), 700);
    await bar(page).getByText("3.txt").waitFor();
    // And without knowing about it.
    await rowAction(page, "4.txt", "Select");
    await bar(page).getByText("2 files selected").waitFor();
  });
});

describe("a row", () => {
  for (const [label, options] of [
    ["with a mouse", { viewport: { width: 1280, height: 900 } }],
    ["on a phone", { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }],
  ] as const) {
    it(`has everything on one line and in order, ${label}`, async () => {
      const { page } = await withVault(options);
      for (const name of ["Rows/Home/a.txt", "Rows/Home/b.txt", "Rows/Travel/c.txt", "Rows/Lease.pdf"]) fileIn(dir, name, "x");
      await page.getByLabel("Upload folder").setInputFiles(join(dir, "Rows"));
      await page.getByText("Stored 4 files.").waitFor();
      await open(page, "Rows");
      const home = row(page, "Home");
      await home.locator(".details", { hasText: "2 files" }).waitFor();
      assert.match(await row(page, "Travel").innerText(), /1 file(?!s)/);

      /** Of each part of a row where it begins and where its middle is, both in whole pixels. */
      const parts = (name: string, ...selectors: string[]) =>
        row(page, name).evaluate(
          (row, selectors) =>
            selectors.map((selector) => {
              const { left, top, height } = row.querySelector(selector)!.getBoundingClientRect();
              return { left: Math.round(left), middle: Math.round(top + height / 2) };
            }),
          selectors,
        );
      const oneLine = (places: Array<{ left: number; middle: number }>, what: string) => {
        assert.deepEqual(places, [...places].sort((a, b) => a.left - b.left), `${what}: the order`);
        for (const { middle } of places) assert.ok(Math.abs(middle - places[0]!.middle) <= 2, `${what}: one line, not ${JSON.stringify(places)}`);
      };
      oneLine(await parts("Home", ".name > .glyph", ".label", ".files", ".menu"), "a folder");
      oneLine(await parts("Lease.pdf", ".name > .glyph", ".label"), "a file");

      // Once something is picked there is a box in front of every name, in the place of the sign.
      await rowAction(page, "Lease.pdf", "Select");
      await bar(page).getByText("Lease.pdf").waitFor();
      await page.mouse.move(0, 0);
      for (const name of ["Home", "Travel", "Lease.pdf"]) {
        const [box, sign] = await row(page, name).evaluate((row) => [
          getComputedStyle(row.querySelector(".tick")!).opacity,
          getComputedStyle(row.querySelector(".name > .glyph")!).visibility,
        ]);
        assert.deepEqual([box, sign], ["1", "hidden"], name);
        oneLine(await parts(name, ".tick", ".label"), `the box of ${name}`);
      }
      oneLine(await parts("Home", ".tick", ".label", ".files", ".menu"), "a folder with a box");
    });
  }
});

describe("hidden photos", () => {
  it("have neither picture nor name, also after a reload and in the next tab, and are not even made", async () => {
    const { context, page } = await withVault();
    await upload(page, [...["1.png", "2.png", "3.png"].map(photo), fileIn(dir, "a.txt", "a")]);
    await page.locator(".film img").nth(2).waitFor();
    const other = await openConsole(context);
    await unlock(other);
    await other.locator(".film img").nth(2).waitFor();

    await page.bringToFront();
    const places = () => page.locator(".tile").evaluateAll((tiles) => tiles.map((tile) => JSON.stringify(tile.getBoundingClientRect())));
    const before = await places();
    await button(page, "Hide photos").click();
    await button(page, "Show photos").waitFor();
    assert.deepEqual(await places(), before);
    assert.equal((await page.locator(".tile").allInnerTexts()).join(""), "");
    assert.equal(await page.locator(".tile :is(img, button, input)").count(), 0);
    assert.equal((await pictures(page)).live, 0);
    await expectNames(page, ["1.png", "2.png", "3.png", "a.txt"]); // an ordinary list stays one
    await button(other, "Show photos").waitFor();
    assert.equal(await other.locator(".film img").count(), 0);

    await page.reload();
    await unlock(page);
    await button(page, "Show photos").waitFor();
    await goTo(page, "Photos");
    await page.locator(".tiles .tile").nth(2).waitFor();
    assert.equal((await page.locator(".tiles").allInnerTexts()).join(""), "");
    assert.equal((await pictures(page)).made, 0);
    await button(page, "Show photos").click();
    await expectTiles(page, ["3.png", "2.png", "1.png"]);
    await page.locator(".tiles img").nth(2).waitFor();
  });

  it("are not picked any more", async () => {
    const { page } = await withVault();
    photo("Private/secret.png");
    await page.getByLabel("Upload folder").setInputFiles(join(dir, "Private"));
    await page.getByText("Stored 1 file.").waitFor();
    await tile(page, "secret.png").getByRole("checkbox").check();
    await bar(page).getByText("secret.png").waitFor();
    await button(page, "Hide photos").click();
    await bar(page).waitFor({ state: "detached" });
    await goTo(page, "Photos");
    await button(page, "Show photos").click();
    await tile(page, "secret.png").getByRole("checkbox").check();
    await button(page, "Hide photos").click();
    await bar(page).waitFor({ state: "detached" });
    assert.equal(await page.getByText("secret.png").count(), 0);
  });
});

describe("locking", () => {
  it("takes back every picture, also those that are being made", async () => {
    const { page } = await withVault();
    // Large enough to take a while each.
    const large = await page.evaluate(async () => {
      const canvas = new OffscreenCanvas(4000, 3000);
      canvas.getContext("2d")!.fillRect(0, 0, 2000, 3000);
      const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg" })).arrayBuffer());
      return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
    });
    await upload(page, Array.from({ length: 16 }, (_, i) => fileIn(dir, `large/${i}.jpg`, Buffer.concat([Buffer.from(large, "base64"), Buffer.from([i])]))));
    const canBeRead = (url: string) =>
      page.evaluate(
        (url) =>
          new Promise<boolean>((resolve) => {
            const image = new Image();
            image.onload = () => resolve(true);
            image.onerror = () => resolve(false);
            image.src = url;
          }),
        url,
      );
    for (let round = 0; round < 3; round++) {
      await goTo(page, "Photos");
      const image = page.locator(".tiles img").nth(round * 3);
      await image.waitFor();
      const url = (await image.getAttribute("src"))!;
      assert.equal(await canBeRead(url), true);
      await lock(page);
      const { live, whenLocking } = await pictures(page);
      assert.deepEqual({ live, whenLocking }, { live: 0, whenLocking: 0 });
      assert.equal(await page.locator("img").count(), 0);
      assert.equal(await canBeRead(url), false);
      await unlock(page);
    }
    // The browser has complained about those three, and was right.
    complaints.splice(0, complaints.length, ...complaints.filter((complaint) => !/ERR_FILE_NOT_FOUND/.test(complaint)));
  });
});

describe("a vault with a thousand photos", () => {
  it("draws what is on the screen, and gets to the end", async () => {
    const { page } = await withVault();
    const many = Array.from({ length: 1000 }, (_, i) => ({ name: `p${String(i).padStart(4, "0")}.png`, mimeType: "image/png", buffer: png(i % 256) }));
    await page.getByLabel("Upload files").setInputFiles(many);
    await page.getByText("Stored 1,000 files.").waitFor({ timeout: 60_000 });
    await row(page, "p0000.png").waitFor();
    assert.ok((await names(page)).length < 400, "not all rows at once");
    await dismissToasts(page);

    await goTo(page, "Photos");
    await page.locator(".tiles img").nth(10).waitFor();
    assert.ok((await page.locator(".tile").count()) < 500, "not all tiles at once");
    const last = tile(page, "p0000.png");
    for (let i = 0; i < 40 && !(await last.count()); i++) {
      await page.mouse.wheel(0, 4000);
      await page.waitForTimeout(50);
    }
    await last.scrollIntoViewIfNeeded();
    await last.locator("img").waitFor();
    assert.equal(await page.locator(".tile").count(), 1000);
    const { live } = await pictures(page);
    assert.ok(live < 150, `${live} pictures on a page that shows some fifty`);

    await goTo(page, "Files");
    await row(page, "p0000.png").waitFor();
    const end = row(page, "p0999.png");
    for (let i = 0; i < 60 && !(await end.count()); i++) {
      await page.mouse.wheel(0, 8000);
      await page.waitForTimeout(50);
    }
    await end.waitFor();
    assert.equal((await names(page)).length, 1000);
  });
});

describe("without a mouse", () => {
  it("photos can be opened, picked, hidden and deleted", async () => {
    const { page } = await withVault();
    await upload(page, ["1.png", "2.png", "3.png"].map(photo));
    await dismissToasts(page);
    await page.locator(".film img").nth(2).waitFor();
    await page.getByRole("searchbox").focus();
    await tabTo(page, /View all/);
    await tabTo(page, /^ {2}3\.png/);
    await page.keyboard.press("Enter");
    await page.getByRole("img", { name: "3.png" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await tabTo(page, /Select 3\.png/);
    await page.keyboard.press("Space");
    await tabTo(page, /Select 2\.png/);
    await page.keyboard.press("Space");
    await bar(page).getByText("2 files selected").waitFor();
    await tabTo(page, /^ {2}Delete/);
    await page.keyboard.press("Enter");
    await expectNames(page, ["1.png"]);
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY");
    await goTo(page, "Photos");
    await tile(page, "1.png").waitFor();
    await tabTo(page, /Hide photos/);
    await page.keyboard.press("Enter");
    await button(page, "Show photos").waitFor();
    await page.keyboard.press("Enter"); // the same button, still in focus
    await tile(page, "1.png").waitFor();
    await tabTo(page, /Select 1\.png/);
    await page.keyboard.press("Space");
    await tabTo(page, /^ {2}Delete/);
    await page.keyboard.press("Enter");
    await page.getByText("There are no photos in this vault.").waitFor();
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY");
  });
});

describe("the look of things", () => {
  for (const [label, width, height] of [["wide", 1280, 860], ["phone", 390, 844]] as const) {
    it(`fits, passes the accessibility check and can be read under the mouse: ${label}`, async () => {
      const { page } = await withVault({ viewport: { width, height } });
      const problems: string[] = [];
      const look = async (view: string) => {
        await page.evaluate(() => scrollTo(0, 0));
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        if (wide > 0) problems.push(`${view}: ${wide} px too wide`);
        for (const problem of [...(await accessibilityProblems(page)), ...(await unreadableUnderMouse(page))]) problems.push(`${view}: ${problem}`);
      };
      await upload(page, [photo("a rather long name for a photo that somebody has made on a phone.jpg"), photo("2.png"), photo("3.png"), fileIn(dir, "broken.jpg", "no"), fileIn(dir, "clip.mp4", "a film"), fileIn(dir, "a.txt", "a")]);
      await newFolder(page, "Folder");
      await dismissToasts(page);
      await page.locator(".film img").nth(1).waitFor();
      await look("files");
      await tick(page, "a.txt").check();
      await look("one picked");
      await tick(page, "Folder").check();
      await look("several picked");
      await button(page, "Hide photos").click();
      await look("hidden photos");
      await goTo(page, "Photos");
      await button(page, "Show photos").click();
      await page.locator(".tiles img").nth(1).waitFor();
      await look("photos");
      await page.locator(".tile").first().getByRole("checkbox").check();
      await look("a photo picked");
      await goTo(page, "Documents");
      await row(page, "a.txt").waitFor();
      await look("documents");
      assert.deepEqual(problems, []);
    });
  }
});

it("made the browser complain about nothing", () => assert.deepEqual(complaints, []));
