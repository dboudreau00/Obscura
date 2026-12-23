/** Files and folders in an open vault: everything a person does with them, and that none get lost on the way. */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { deflateSync } from "node:zlib";

import type { BrowserContext, Page } from "playwright-core";

import { buildZip, sidecarJson } from "../../../packages/crypto-core/test/zip-fixture.ts";
import {
  accessibilityProblems,
  button,
  complaints,
  createVault,
  expectNames,
  fileIn,
  goTo,
  holdVault,
  names,
  newProfile,
  openConsole,
  passPhrase,
  row,
  rowAction,
  startServer,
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

async function withVault(options: object = {}): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newProfile(base, options);
  const page = await openConsole(context);
  await button(page, /^This browser/).click();
  await createVault(page);
  return { context, page };
}

const openFolder = async (page: Page, name: string) => {
  await button(page, name).click();
  await page.locator("[aria-current=page]", { hasText: name }).waitFor();
  await page.locator("[aria-busy=false]").waitFor();
};
const toTop = async (page: Page) => {
  await button(page, "All files").click();
  await page.locator(".crumbs [aria-current=page]", { hasText: "All files" }).waitFor();
  await page.locator("[aria-busy=false]").waitFor();
};
/** A real picture of one colour, so that the browser has something to decode. */
function png(red: number): Buffer {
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

describe("uploading", () => {
  it("keeps folders and gives a name that is taken a number, for the file and never for the folder", async () => {
    const { page } = await withVault();
    for (const day of ["day 1", "day 2", "my.photos"]) fileIn(dir, `Trip/${day}/IMG_1.jpg`, randomBytes(1000));
    fileIn(dir, "Trip/my.photos/README", "read me");
    for (let i = 0; i < 2; i++) {
      await page.getByLabel("Upload folder").setInputFiles(join(dir, "Trip"));
      await page.getByText("Stored 4 files.").nth(i).waitFor();
    }
    await expectNames(page, ["Trip"]);
    await openFolder(page, "Trip");
    await expectNames(page, ["day 1", "day 2", "my.photos"]);
    await openFolder(page, "my.photos");
    await expectNames(page, ["IMG_1 (2).jpg", "IMG_1.jpg", "README", "README (2)"]);
  });

  it("takes a dropped folder as it is, the empty ones in it included", async () => {
    const { context, page } = await withVault();
    fileIn(dir, "Dropped/deep/er/note.txt", "x");
    fileIn(dir, "Dropped/empty/.keep", "x");
    const { mkdirSync, rmSync } = await import("node:fs");
    rmSync(join(dir, "Dropped/empty/.keep"));
    mkdirSync(join(dir, "Dropped/also empty"));
    const session = await context.newCDPSession(page);
    const { x, y, width, height } = (await page.locator(".dropzone").boundingBox())!;
    for (const type of ["dragEnter", "dragOver", "drop"] as const) {
      await session.send("Input.dispatchDragEvent", { type, x: x + width / 2, y: y + height / 2, data: { items: [], files: [join(dir, "Dropped"), fileIn(dir, "loose.txt", "y")], dragOperationsMask: 1 } });
    }
    await page.getByText("Stored 2 files.").waitFor();
    await expectNames(page, ["Dropped", "loose.txt"]);
    await openFolder(page, "Dropped");
    await expectNames(page, ["also empty", "deep", "empty"]);
    await openFolder(page, "deep");
    await openFolder(page, "er");
    await expectNames(page, ["note.txt"]);
  });

  it("stores what it can, and lists what it could not with the reason", async () => {
    const { page } = await withVault();
    const long = `${"long name ".repeat(18)}.txt`;
    // From memory: not every disk takes a name like that.
    await page.getByLabel("Upload files").setInputFiles(["a.txt", long, "b.txt"].map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from("x") })));
    const report = page.getByRole("alert");
    await report.getByText("2 files stored, 1 not stored.").waitFor();
    assert.match(await report.innerText(), /long name long name[^]*The name is too long/);
    await expectNames(page, ["a.txt", "b.txt"]);
    await report.getByRole("button", { name: "Close" }).click();
    await report.waitFor({ state: "detached" });
  });

  it("stops when asked, and keeps what is stored", async () => {
    const { page } = await withVault();
    const many = Array.from({ length: 10 }, (_, i) => fileIn(dir, `many/${i}.bin`, randomBytes(9_000_000)));
    await page.getByLabel("Upload files").setInputFiles(many);
    await page.waitForFunction(() => /[2-9] of 10/.test(document.querySelector(".jobbar .numbers")?.textContent ?? ""));
    await button(page, "Stop").click();
    const told = await page.getByRole("alert").innerText();
    const [, stored, left] = /(\d+) files? stored, (\d+) left out/.exec(told) ?? [];
    assert.equal(Number(stored) + Number(left), 10, told);
    assert.ok(Number(stored) > 0 && Number(left) > 0, told);
    await page.locator("[aria-busy=false]").waitFor();
    assert.equal((await names(page)).length, Number(stored));
  });

  it("does the next drop after this one, and the same file twice is two files", async () => {
    const { page } = await withVault();
    const note = fileIn(dir, "twice.txt", "x");
    await page.getByLabel("Upload files").setInputFiles(fileIn(dir, "big.bin", randomBytes(20_000_000)));
    await page.getByLabel("Upload files").setInputFiles(note);
    await page.getByLabel("Upload files").setInputFiles(note);
    await page.getByText("Stored 1 file.").nth(2).waitFor();
    await expectNames(page, ["big.bin", "twice (2).txt", "twice.txt"]);
  });
});

describe("folders and names", () => {
  it("can be made, renamed, moved and deleted, and never replace anything", async () => {
    const { page } = await withVault();
    await upload(page, [fileIn(dir, "one.txt", "one"), fileIn(dir, "two.txt", "two")]);
    await button(page, "New folder").click();
    await page.getByLabel("Name", { exact: true }).fill("Papers");
    await page.keyboard.press("Enter");
    await expectNames(page, ["Papers", "one.txt", "two.txt"]);

    await rowAction(page, "one.txt", "Rename");
    for (const [name, words] of [
      ["two.txt", 'There is already something called "two.txt" here.'],
      ["a/b.txt", "That did not work: a name cannot have a slash in it"],
      ["..", '".." cannot be used as a name.'],
    ] as const) {
      await page.getByLabel("Name", { exact: true }).fill(name);
      await button(page, "Rename").click();
      await page.getByRole("alert").getByText(words).waitFor();
    }
    await page.getByLabel("Name", { exact: true }).fill("first.txt");
    await button(page, "Rename").click();
    await expectNames(page, ["Papers", "first.txt", "two.txt"]);

    await rowAction(page, "first.txt", "Move");
    const dialog = page.getByRole("dialog");
    assert.equal(await dialog.getByRole("button", { name: "Move here" }).isDisabled(), true);
    await dialog.getByRole("button", { name: "Papers" }).click();
    await dialog.getByText("No folders in here.").waitFor();
    await dialog.getByRole("button", { name: "Move here" }).click();
    await expectNames(page, ["Papers", "two.txt"]);

    await rowAction(page, "Papers", "Rename");
    await page.getByLabel("Name", { exact: true }).fill("Documents");
    await button(page, "Rename").click();
    await expectNames(page, ["Documents", "two.txt"]);
    await openFolder(page, "Documents");
    await expectNames(page, ["first.txt"]);
    await toTop(page);

    await rowAction(page, "Documents", "Move");
    await page.getByRole("dialog").getByText("No folders in here.").waitFor(); // not into itself
    await page.keyboard.press("Escape");

    await rowAction(page, "Documents", "Delete");
    await button(page, "Move to trash").click();
    await expectNames(page, ["two.txt"]);
    await button(page, "Undo").click();
    await page.getByText("Restored Documents/first.txt.").waitFor();
    await expectNames(page, ["Documents", "two.txt"]);
  });

  it("show how large and how old things are", async () => {
    const { page } = await withVault();
    await upload(page, [fileIn(dir, "exact.bin", randomBytes(1536)), fileIn(dir, "empty.bin", "")]);
    const year = String(new Date().getFullYear());
    assert.match(await row(page, "exact.bin").locator(".details").innerText(), new RegExp(`1\\.5 KB[^]*${year}`));
    assert.match(await row(page, "empty.bin").locator(".details").innerText(), /0 B/);
  });
});

describe("deleting", () => {
  it("can be undone, and does not leave a keyboard at the top of the page", async () => {
    const { page } = await withVault();
    await upload(page, [fileIn(dir, "keep.txt", "k"), fileIn(dir, "drop.txt", "d")]);
    await rowAction(page, "drop.txt", "Delete");
    await expectNames(page, ["keep.txt"]);
    assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY");
    await button(page, "Undo").click();
    await expectNames(page, ["drop.txt", "keep.txt"]);
  });

  it("goes to a trash that gives back, and forgets only after asking", async () => {
    const { page } = await withVault();
    const files = ["1.txt", "2.txt", "3.txt"].map((name) => fileIn(dir, name, name));
    await upload(page, files);
    for (const name of ["1.txt", "2.txt", "3.txt"]) await rowAction(page, name, "Delete");
    await page.getByText("This folder is empty").waitFor();
    await goTo(page, "Trash");
    await row(page, "2.txt").getByRole("button", { name: "Restore" }).click();
    await page.getByText("Restored 2.txt.").waitFor();
    await row(page, "1.txt").getByRole("button", { name: "Delete forever" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    assert.equal(await row(page, "1.txt").count(), 1);
    await row(page, "1.txt").getByRole("button", { name: "Delete forever" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete forever" }).click();
    await row(page, "1.txt").waitFor({ state: "detached" });
    await button(page, /^Empty the trash/).click();
    await page.getByRole("dialog").getByRole("button", { name: "Empty the trash" }).click();
    await page.getByText("The trash is empty.").waitFor();
    await goTo(page, "Files");
    await expectNames(page, ["2.txt"]);
  });

  it("loses nothing when a folder is deleted in one tab while another one stores into it", async () => {
    const { context, page } = await withVault();
    const other = await openConsole(context);
    await unlock(other);
    await button(page, "New folder").click();
    await page.getByLabel("Name", { exact: true }).fill("Shared");
    await page.keyboard.press("Enter");
    await expectNames(page, ["Shared"]);
    await other.reload();
    await unlock(other);
    await openFolder(other, "Shared");
    const files = (kind: string, n: number) => Array.from({ length: n }, (_, i) => fileIn(dir, `into/${kind}-${i}.bin`, randomBytes(200_000)));
    await upload(other, files("before", 3));

    // As if a large file were on its way in the other tab, so that the order of things is not left to chance:
    // the folder waits for that file, and the next files wait for the folder.
    const release = await holdVault(other, "shared");
    await rowAction(page, "Shared", "Delete");
    await button(page, "Move to trash").click();
    await page.waitForFunction(async () => (await navigator.locks.query()).pending?.some((lock) => lock.mode === "exclusive"));
    await other.getByLabel("Upload files").setInputFiles(files("after", 5));
    await other.waitForFunction(async () => (await navigator.locks.query()).pending?.some((lock) => lock.mode === "shared"));
    await release();
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await other.getByText("Stored 5 files.").waitFor();

    await goTo(page, "Trash");
    await page.getByRole("button", { name: "Restore" }).nth(2).waitFor();
    assert.equal(await page.getByRole("button", { name: "Restore" }).count(), 3);
    await goTo(page, "Files");
    await expectNames(page, ["Shared"]);
    await openFolder(page, "Shared");
    await expectNames(page, Array.from({ length: 5 }, (_, i) => `after-${i}.bin`));
  });
});

describe("going to another page meanwhile", () => {
  it("shows there what was still being done, and here what was done there", async () => {
    const { page } = await withVault();
    await upload(page, ["a.txt", "b.txt"].map((name) => fileIn(dir, name, name)));
    let release = await holdVault(page);
    await rowAction(page, "a.txt", "Delete");
    await goTo(page, "Trash");
    await page.getByText("The trash is empty.").waitFor();
    await release();
    await expectNames(page, ["a.txt"]);

    release = await holdVault(page);
    await button(page, "Restore").click();
    await goTo(page, "Files");
    await expectNames(page, ["b.txt"]);
    await page.getByLabel("Upload files").setInputFiles(fileIn(dir, "c.txt", "c"));
    await goTo(page, "Security");
    await goTo(page, "Files");
    await expectNames(page, ["b.txt"]);
    await release();
    await expectNames(page, ["a.txt", "b.txt", "c.txt"]);
  });

  it("does not lose the list of files that could not be stored", async () => {
    const { page } = await withVault();
    const release = await holdVault(page);
    const files = ["a.txt", `${"long name ".repeat(18)}.txt`].map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from("x") }));
    await page.getByLabel("Upload files").setInputFiles(files);
    await goTo(page, "Security");
    await release();
    await page.getByText("Some files were not stored.").waitFor();
    await button(page, "Show").click();
    assert.match(await page.getByRole("alert").innerText(), /1 file stored, 1 not stored\.[^]*long name long name[^]*The name is too long/);
  });
});

describe("a new phrase in the middle of an upload", () => {
  it("ends neither the upload nor what it has to say", async () => {
    const { page } = await withVault();
    const release = await holdVault(page);
    const files = ["a.txt", `${"long name ".repeat(18)}.txt`, "b.txt"].map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from("x") }));
    await page.getByLabel("Upload files").setInputFiles(files);
    await goTo(page, "Security");
    await button(page, "Make a new phrase").click();
    await page.getByRole("dialog").getByRole("button", { name: "Make a new phrase" }).click();
    await release();
    await passPhrase(page);
    await button(page, "Show").click();
    assert.match(await page.getByRole("alert").innerText(), /2 files stored, 1 not stored\./);
    await expectNames(page, ["a.txt", "b.txt"]);
  });
});

describe("importing from Google Photos", () => {
  it("takes the archives that are dropped on it, leaves out what is damaged and says so", async () => {
    const { page } = await withVault();
    const photo = (name: string) => `Takeout/Google Photos/Photos from 2019/${name}`;
    const archive = await buildZip([
      { name: photo("one.jpg"), data: png(1) },
      { name: photo("one.jpg.supplemental-metadata.json"), data: Buffer.from(sidecarJson("one.jpg", { takenAt: 1_546_300_800 })) },
      { name: photo("two.jpg"), data: png(2), badCrc: true },
      { name: "Takeout/archive_browser.html", data: Buffer.from("<html>") },
    ]);
    await goTo(page, "Import");
    const release = await holdVault(page);
    const dropped = await page.evaluateHandle((bytes) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0))], "takeout-001.zip"));
      return transfer;
    }, Buffer.from(archive).toString("base64"));
    await page.locator(".dropzone").dispatchEvent("drop", { dataTransfer: dropped });
    await page.getByRole("progressbar", { name: "Importing takeout-001.zip" }).waitFor();
    await goTo(page, "Files");
    await release();
    await page.getByText("Some of takeout-001.zip was not stored.").waitFor();
    await openFolder(page, "Photos");
    await openFolder(page, "2019");
    await openFolder(page, "01");
    await expectNames(page, ["one.jpg"]);
    await button(page, "Show").click();
    const outcome = page.locator(".notice", { hasText: "takeout-001.zip" });
    assert.match(await outcome.innerText(), /1 item stored, 1 not stored\.[^]*two\.jpg/);

    // The same archive once more stores nothing twice.
    await page.getByLabel("Choose .zip files").setInputFiles({ name: "takeout-001.zip", mimeType: "application/zip", buffer: Buffer.from(archive) });
    await outcome.nth(1).waitFor();
    assert.match(await outcome.nth(1).innerText(), /0 items stored, 1 imported before, 1 not stored\./);
  });
});

describe("searching", () => {
  it("looks into every folder, whatever the letters look like", async () => {
    const { page } = await withVault();
    fileIn(dir, "Find/2025/Été à la mer.jpg", randomBytes(10));
    fileIn(dir, "Find/2025/other.txt", "x");
    fileIn(dir, "Find/mer.txt", "x");
    await page.getByLabel("Upload folder").setInputFiles(join(dir, "Find"));
    await page.getByText("Stored 3 files.").waitFor();
    const field = page.getByLabel("Search the vault");
    await field.fill("été".normalize("NFD"));
    await expectNames(page, ["Été à la mer.jpg"]);
    assert.match(await row(page, "Été à la mer.jpg").innerText(), /Find\/2025/);
    await field.fill("MER");
    await expectNames(page, ["Été à la mer.jpg", "mer.txt"]);
    await field.fill("2025");
    await button(page, "2025").click();
    await expectNames(page, ["Été à la mer.jpg", "other.txt"]);
    assert.equal(await field.inputValue(), "");
    await field.fill("nothing like this");
    await page.getByText("Nothing in the vault has “nothing like this” in its name.").waitFor();

    // What was found can be changed from there, and the result follows.
    await field.fill("other");
    await rowAction(page, "other.txt", "Delete");
    await page.getByText(/^Nothing in the vault has/).waitFor();
  });
});

describe("pictures", () => {
  it("are shown, one after the other, and can be saved", async () => {
    const { page } = await withVault();
    const picture = png(200);
    await upload(page, [fileIn(dir, "a.png", picture), fileIn(dir, "b.png", png(20)), fileIn(dir, "c.txt", "x"), fileIn(dir, "d.jpg", "not a picture")]);
    await button(page, "a.png").click();
    const preview = page.getByRole("dialog", { name: "a.png" });
    const image = preview.getByRole("img", { name: "a.png" });
    await image.waitFor();
    assert.deepEqual(await image.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]), [40, 30]);
    const [file] = await Promise.all([page.waitForEvent("download"), preview.getByRole("button", { name: "Save" }).click()]);
    assert.equal(file.suggestedFilename(), "a.png");
    assert.ok(readFileSync(await file.path()).equals(picture));
    await page.keyboard.press("ArrowRight");
    await page.getByRole("img", { name: "b.png" }).waitFor();
    await button(page, "Next image").click();
    await page.getByText("This browser cannot show this image. Save it to open it with another program.").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => performance.getEntriesByType("resource").filter((entry) => entry.name.startsWith("http") && !entry.name.includes("/assets/") && !/favicon|\/v1\//.test(entry.name)).length), 0);
  });
});

describe("without a mouse", () => {
  it("every step from the first visit to a renamed file can be done", async () => {
    const page = await openConsole(await newProfile(base));
    const press = async (...keys: string[]) => {
      for (const key of keys) await page.keyboard.press(key);
    };
    /** Go on with Tab until the wanted thing has the focus. */
    const tabTo = async (name: RegExp) => {
      for (let i = 0; i < 40; i++) {
        const at = await page.evaluate(() => {
          const element = document.activeElement as HTMLInputElement | null;
          if (element === document.body) return "";
          return `${element?.getAttribute("aria-label") ?? ""} ${element?.labels?.[0]?.textContent ?? ""} ${element?.textContent ?? ""}`;
        });
        if (name.test(at)) return;
        await press("Tab");
      }
      assert.fail(`Tab never reached ${name}`);
    };
    await tabTo(/This browser/);
    await press("Enter");
    await page.getByLabel("Password for the new vault").waitFor();
    await page.keyboard.type("keyboard only");
    await press("Tab");
    await page.keyboard.type("keyboard only");
    await press("Enter");
    await button(page, "Show the phrase").waitFor();
    await tabTo(/Show the phrase/);
    await press("Enter");
    const words = await page.locator(".phrase-word .word").allInnerTexts();
    await tabTo(/I have written it down/);
    await press("Enter");
    for (let i = 0; i < 3; i++) {
      await tabTo(/^Word \d+/);
      const label = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
      await page.keyboard.type(words[Number(label?.split(" ")[1]) - 1]!);
      await press("Tab");
    }
    await tabTo(/Check/);
    await press("Enter", "Enter");
    await page.getByText("This folder is empty").waitFor();
    await tabTo(/Upload files/);
    await tabTo(/New folder/);
    await press("Enter");
    await page.keyboard.type("Letters");
    await press("Enter");
    await expectNames(page, ["Letters"]);
    await tabTo(/Actions for Letters/);
    await press("Enter", "Enter"); // the first item is Rename
    await page.getByLabel("Name", { exact: true }).waitFor();
    await page.keyboard.type("Post");
    await press("Enter");
    await expectNames(page, ["Post"]);
    await tabTo(/^ {2}Lock/);
    await press("Enter");
    await page.getByLabel("Password", { exact: true }).waitFor();
  });
});

describe("the look of things", () => {
  for (const [label, width, height] of [["wide", 1280, 860], ["phone", 390, 844]] as const) {
    it(`fits and passes the accessibility check: ${label}`, async () => {
      const context = await newProfile(base, { viewport: { width, height } });
      const page = await openConsole(context);
      const problems: string[] = [];
      const look = async (view: string) => {
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        if (wide > 0) problems.push(`${view}: ${wide} px too wide`);
        for (const problem of await accessibilityProblems(page)) problems.push(`${view}: ${problem}`);
      };
      await look("first visit");
      await button(page, /^This browser/).click();
      await page.getByLabel("Password for the new vault").waitFor();
      await look("create");
      await page.getByLabel("Password for the new vault").fill("a password");
      await page.getByLabel("The same again").fill("a password");
      await button(page, "Create vault").click();
      await button(page, "Show the phrase").waitFor();
      await look("phrase covered");
      await button(page, "Show the phrase").click();
      const words = await page.locator(".phrase-word .word").allInnerTexts();
      await look("phrase");
      await button(page, "I have written it down").click();
      await look("quiz");
      for (const field of await page.locator(".phrase-word.quiz").all()) {
        await field.locator("input").fill(words[Number(await field.locator(".n").innerText()) - 1]!);
      }
      await button(page, "Check").click();
      await button(page, "Open the vault").click();
      await page.getByText("This folder is empty").waitFor();
      await look("empty folder");
      await upload(page, [fileIn(dir, "a rather long name for a file that somebody has made on a phone.jpg", png(9)), fileIn(dir, "b.txt", "b")]);
      await look("files");
      await button(page, "Actions for b.txt").click();
      await look("row menu");
      await page.getByRole("menuitem", { name: "Move" }).click();
      await page.getByText("No folders in here.").waitFor();
      await look("move");
      await page.keyboard.press("Escape");
      await button(page, "a rather long name for a file that somebody has made on a phone.jpg").click();
      await page.getByRole("img", { name: /rather long/ }).waitFor();
      await look("picture");
      await page.keyboard.press("Escape");
      await rowAction(page, "b.txt", "Delete");
      await goTo(page, "Trash");
      await row(page, "b.txt").waitFor();
      await look("trash");
      await goTo(page, "Import");
      await look("import");
      await button(page, "Lock").click();
      await page.getByLabel("Password", { exact: true }).waitFor();
      await look("unlock");
      await button(page, "Use the recovery phrase").click();
      await look("unlock with phrase");
      await button(page, "More about My vault").click();
      await page.getByRole("menuitem", { name: "Delete vault" }).click();
      await look("delete vault");
      assert.deepEqual(problems, []);
    });
  }
});

it("keeps every button readable while the mouse is on it", async () => {
  const context = await newProfile(base);
  const page = await openConsole(context);
  const problems = await unreadableUnderMouse(page);
  await button(page, /^This browser/).click();
  await createVault(page);
  await upload(page, fileIn(dir, "a.txt", "a"));
  problems.push(...(await unreadableUnderMouse(page)));
  await button(page, "New folder").click();
  await page.getByLabel("Name", { exact: true }).fill("Folder");
  problems.push(...(await unreadableUnderMouse(page, page.getByRole("dialog"))));
  await page.keyboard.press("Escape");
  await goTo(page, "Import");
  problems.push(...(await unreadableUnderMouse(page)));
  await button(page, "Lock").click();
  await page.getByLabel("Password", { exact: true }).fill("something");
  problems.push(...(await unreadableUnderMouse(page)));
  await button(page, "More about My vault").click();
  await page.getByRole("menuitem", { name: "Delete vault" }).click();
  await page.getByLabel("Type My vault to delete it").fill("My vault");
  problems.push(...(await unreadableUnderMouse(page, page.getByRole("dialog"))));
  assert.deepEqual(problems, []);
});

it("made the browser complain about nothing", () => assert.deepEqual(complaints, []));
