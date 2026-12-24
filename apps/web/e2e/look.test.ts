/** What the console looks like, as far as a test can tell: that it fits, can be read, says the truth and holds still. */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";

import type { Page } from "playwright-core";

import {
  PASSWORD,
  accessibilityProblems,
  button,
  complaints,
  createVault,
  dismissToasts,
  fileIn,
  goTo,
  holdVault,
  lock,
  newProfile,
  open,
  openConsole,
  passPhrase,
  png,
  row,
  rowAction,
  startServer,
  tabTo,
  tempDir,
  unlock,
  upload,
  uploadFolder,
} from "./harness.ts";

let base = "";
const dir = tempDir();
before(async () => {
  base = await startServer();
});

async function withVault(options: object = {}): Promise<Page> {
  const page = await openConsole(await newProfile(base, options));
  await button(page, /^This browser/).click();
  await createVault(page);
  return page;
}
const moving = { reducedMotion: "no-preference" } as const;

describe("every view", () => {
  for (const [width, height] of [
    [1440, 900],
    [1280, 720],
    [900, 720],
    [390, 844],
    [320, 640],
  ] as const) {
    it(`fits and passes the accessibility check at ${width} by ${height}`, async () => {
      const page = await openConsole(await newProfile(base, { viewport: { width, height } }));
      const problems: string[] = [];
      const look = async (view: string) => {
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        if (wide > 0) problems.push(`${view}: ${wide} px too wide`);
        for (const problem of await accessibilityProblems(page)) problems.push(`${view}: ${problem}`);
        // One gold button at most, and the question on top of a page has its own.
        const gold = await page.evaluate(() => {
          const within = document.querySelector("dialog[open]") ?? document;
          return [...within.querySelectorAll<HTMLElement>(".primary")].filter((one) => one.checkVisibility()).length;
        });
        if (gold > 1) problems.push(`${view}: ${gold} gold buttons`);
      };

      await look("first visit");
      await button(page, /^This browser/).click();
      await page.getByLabel("Password for the new vault").fill(PASSWORD);
      await look("a new vault");
      await page.getByLabel("The same again").fill(PASSWORD);
      await button(page, "Create vault").click();
      await button(page, "Show the phrase").waitFor();
      await look("phrase, covered");
      await button(page, "Show the phrase").click();
      await button(page, "Show as one code").click();
      await look("phrase");
      await button(page, "I have written it down").click();
      await look("phrase, asked for");
      await button(page, "Show the phrase again").click();
      await passPhrase(page);
      await page.getByText("This folder is empty").waitFor();
      await look("empty");

      for (const name of ["Papers/2025/Lease.pdf", "Papers/Travel insurance.pdf"]) fileIn(dir, name, "x");
      await uploadFolder(page, `${dir}/Papers`);
      await page.getByText("Stored 2 files.").waitFor();
      await upload(page, [...["Lake.png", "Ridge.png", "Cabin.png", "Harbour.png"].map((name) => fileIn(dir, name, png(name.length * 20))), fileIn(dir, "Notes about the house and everything that has to be done in it.txt", "x")]);
      await dismissToasts(page);
      await page.locator(".film img").nth(1).waitFor();
      await look("files");
      await rowAction(page, "Papers", "Select");
      await rowAction(page, "Lake.png", "Select");
      await look("several picked");
      await button(page, "Clear").click();
      await button(page, "Actions for Lake.png").click();
      await look("menu of a row");
      await page.keyboard.press("Escape");
      await rowAction(page, "Papers", "Delete");
      await look("a question");
      await page.keyboard.press("Escape");
      await open(page, "Papers");
      await open(page, "2025");
      await row(page, "Lease.pdf").waitFor();
      await look("a folder");
      await page.getByLabel("Search the vault").fill("e");
      await row(page, "Travel insurance.pdf").waitFor();
      await look("search results");
      await rowAction(page, "Travel insurance.pdf", "Delete");
      await dismissToasts(page);
      await goTo(page, "Photos");
      await page.locator(".tiles img").nth(3).waitFor();
      await look("photos");
      await page.locator(".tile .picture").first().click();
      await page.getByRole("img").waitFor();
      await look("a picture");
      await page.keyboard.press("Escape");
      await goTo(page, "Documents");
      await row(page, "Lease.pdf").waitFor();
      await look("documents");
      await goTo(page, "Trash");
      await row(page, "Papers/Travel insurance.pdf").waitFor();
      await look("trash");
      for (const name of ["Import", "Security"]) {
        await goTo(page, name);
        await look(name);
      }
      await button(page, "Make a new phrase").click();
      await look("a question on the security page");
      await page.keyboard.press("Escape");
      await goTo(page, "Check and export");
      await button(page, "Quick check").click();
      await page.getByText("Everything is in order.").waitFor();
      await look("check");
      await goTo(page, "Account");
      await look("account");

      const release = await holdVault(page);
      await goTo(page, "Files");
      await page.getByLabel("Upload files").setInputFiles([fileIn(dir, "one.txt", "1"), fileIn(dir, "two.txt", "2")]);
      await page.getByRole("progressbar").waitFor();
      await look("something running");
      await release();
      await page.getByText("Stored 2 files.").waitFor();
      await lock(page);
      await look("locked");
      await page.getByLabel("Password", { exact: true }).fill("wrong");
      await button(page, "Unlock").click();
      await page.getByRole("alert").waitFor();
      await look("denied");
      await button(page, "Use the recovery phrase").click();
      await look("locked, with the phrase");
      await button(page, "Add a vault").click();
      await look("another vault");
      assert.deepEqual(problems, []);
    });
  }
});

describe("the recovery phrase", () => {
  it("never has a word cut off, whatever the window and the letters of the system", async () => {
    const page = await openConsole(await newProfile(base));
    await button(page, /^This browser/).click();
    await page.getByLabel("Password for the new vault").fill(PASSWORD);
    await page.getByLabel("The same again").fill(PASSWORD);
    await button(page, "Create vault").click();
    await button(page, "Show the phrase").click();
    const cut: string[] = [];
    for (const letters of ["", "Courier New", "Verdana"]) {
      for (const width of [1280, 900, 899, 760, 720, 640, 600, 599, 390, 360, 320, 280]) {
        await page.setViewportSize({ width, height: 800 });
        const found = await page.locator(".phrase-grid").evaluate((grid: HTMLElement, letters) => {
          // The longest words of the list, and wide ones among them. The phrase of this run may have none.
          const words = ["mushroom", "squirrel", "accident", "aluminum", "mechanic", "mountain", "movement", "champion"];
          grid.style.fontFamily = letters;
          return [...grid.querySelectorAll<HTMLElement>(".phrase-word")].flatMap((box, i) => {
            const word = box.querySelector<HTMLElement>(".word")!;
            word.style.fontFamily = letters;
            word.textContent = words[i % words.length]!;
            const text = document.createRange();
            text.selectNodeContents(word);
            const [over, lines] = [text.getBoundingClientRect().right - box.getBoundingClientRect().right, text.getClientRects().length];
            return over > -4 || lines !== 1 ? [`${word.textContent}, ${Math.round(over)} px, ${lines} lines`] : [];
          });
        }, letters);
        if (found.length) cut.push(`${letters || "own letters"} at ${width}: ${found[0]}`);
      }
    }
    assert.deepEqual(cut, []);
  });
});

describe("the lock", () => {
  /** Every state it has been in since the page was opened, one after the other. */
  const watch = (page: Page) =>
    page.addInitScript(() => {
      const states: string[] = [];
      Object.assign(window, { states });
      let last = "";
      const note = () => {
        const state = document.querySelector(".brand .lockmark, .rail .lockmark, .bar .lockmark")?.getAttribute("data-state");
        if (state && state !== last) states.push((last = state));
      };
      new MutationObserver(note).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] });
    });
  const states = (page: Page) => page.evaluate(() => (window as unknown as { states: string[] }).states.splice(0));

  it("shows what is going on, also while a key is derived and after a wrong password", async () => {
    const page = await withVault();
    await lock(page);
    await watch(page);
    await page.reload();
    const field = page.getByLabel("Password", { exact: true });
    await field.waitFor();
    assert.deepEqual(await states(page), ["locked"]);

    await field.fill("not this one");
    await button(page, "Unlock").click();
    await page.getByRole("alert").waitFor();
    assert.deepEqual(await states(page), ["working", "denied"]);
    await page.waitForTimeout(800);
    assert.deepEqual(await states(page), [], "it stays like that for as long as the page says so");

    await unlock(page);
    assert.deepEqual(await states(page), ["working", "locked", "unlocked"]); // shut in the new place, and then it opens

    const release = await holdVault(page);
    await page.getByLabel("Upload files").setInputFiles(fileIn(dir, "a.bin", randomBytes(1000)));
    await page.getByRole("progressbar").waitFor();
    assert.deepEqual(await states(page), ["working"]);
    await release();
    await page.getByText("Stored 1 file.").waitFor();
    await page.getByRole("progressbar").waitFor({ state: "detached" });
    assert.deepEqual(await states(page), ["unlocked"]);
    await lock(page);
    assert.equal((await states(page)).at(-1), "locked");
  });
});

describe("the menu", () => {
  it("stays where it is, with Lock in reach, also in a low window", async () => {
    const page = await withVault({ viewport: { width: 1280, height: 720 } });
    await upload(page, Array.from({ length: 40 }, (_, i) => fileIn(dir, `many/${i}.txt`, "x")));
    for (const height of [720, 640]) {
      await page.setViewportSize({ width: 1280, height });
      await page.evaluate(() => scrollTo(0, 0));
      const places = () =>
        page.locator(".rail").evaluate((rail) => [...rail.querySelectorAll("nav button, .switch, .lock")].map((one) => one.getBoundingClientRect()).map(({ top, bottom }) => [Math.round(top), Math.round(bottom)]));
      const before = await places();
      assert.equal(before.length, 10);
      for (const [i, [top, bottom]] of before.entries()) {
        assert.ok(top! >= 0 && bottom! <= height, `the ${i + 1}. entry is outside at ${height}: ${top} to ${bottom}`);
        if (i > 0) assert.ok(top! >= before[i - 1]![1]!, `the ${i + 1}. entry lies on the one before at ${height}`);
      }
      await page.mouse.move(800, 400);
      await page.mouse.wheel(0, 1000);
      await page.waitForFunction(() => scrollY > 300);
      assert.deepEqual(await places(), before);
    }
  });

  it("is a bar on top in a narrow window, with the name of the vault, Lock and the way to every page", async () => {
    const page = await withVault({ viewport: { width: 899, height: 800 } });
    assert.equal(await page.locator(".rail").count(), 0);
    const bar = page.locator(".bar");
    await bar.getByText("My vault").waitFor();
    await button(page, "Menu").click();
    assert.deepEqual(await page.getByRole("menuitem").allInnerTexts(), ["Files", "Photos", "Documents", "Trash", "Import", "Security", "Check and export", "Account"]);
    await page.locator(".menu-list").getByText("In this browser").waitFor();
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 900, height: 800 });
    await page.locator(".rail").waitFor();
    assert.equal(await bar.count(), 0);
    await lock(page);
  });

  it("can be skipped with the keyboard", async () => {
    const page = await withVault();
    await page.reload();
    await unlock(page);
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.keyboard.press("Tab");
    await tabTo(page, /Skip the menu/);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Search the vault");
  });
});

describe("the Reactive UI", () => {
  const motion = (page: Page) =>
    page.evaluate(() => ({
      arriving: [...document.querySelectorAll(".grid > .panel")].map((panel) => {
        const { animationName, animationDuration, animationDelay } = getComputedStyle(panel);
        return animationName === "none" ? "none" : `${animationName} ${animationDuration} ${animationDelay}`;
      }),
      light: [...document.querySelectorAll<HTMLElement>(".grid > .panel")].map((panel) => panel.style.getPropertyValue("--x")).join(""),
      ripples: document.querySelectorAll(".ripple").length,
    }));
  const press = async (page: Page) => {
    const target = button(page, "Export everything");
    const { x, y, width, height } = (await target.boundingBox())!;
    await page.waitForFunction(() => !document.querySelector(".ripple")); // of what was pressed to get here
    await page.mouse.move(x + 5, y + 5);
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    const seen = await motion(page);
    await page.mouse.move(x + width / 2, y + height + 60); // and not on the button
    await page.mouse.up();
    return seen;
  };

  it("is off until somebody wants it, and then nothing of it is there", async () => {
    const page = await withVault(moving);
    assert.equal(await page.getByRole("switch", { name: "Reactive UI" }).getAttribute("aria-checked"), "false");
    await goTo(page, "Check and export");
    assert.deepEqual(await press(page), { arriving: ["none", "none"], light: "", ripples: 0 });
  });

  it("lets panels come in one after another, a light follow the pointer and buttons ripple", async () => {
    const page = await withVault(moving);
    await page.getByRole("switch", { name: "Reactive UI" }).click();
    await goTo(page, "Security");
    assert.deepEqual((await motion(page)).arriving, ["0s", "0.065s", "0.13s", "0.195s", "0.26s"].map((delay) => `arrive 0.32s ${delay}`));
    await goTo(page, "Check and export");
    const first = await press(page);
    assert.equal(first.ripples, 1);
    await page.waitForFunction(() => !document.querySelector(".ripple"));
    const panel = page.locator(".grid > .panel").first();
    const { x, y } = (await panel.boundingBox())!;
    for (const at of [40, 90]) {
      await page.mouse.move(x + at, y + 20);
      await page.waitForFunction((at) => document.querySelector<HTMLElement>(".grid > .panel")!.style.getPropertyValue("--x") === `${at}px`, at);
    }
    // It is remembered, and it brings the meter for a new password.
    await page.reload();
    await page.locator(".splash").waitFor({ state: "detached" });
    assert.equal(await page.getByRole("switch", { name: "Reactive UI" }).getAttribute("aria-checked"), "true");
    await unlock(page);
    await goTo(page, "Security");
    for (const password of ["abc", "correct horse", "Correct horse battery staple 27!"]) {
      await page.getByLabel("New password", { exact: true }).fill(password);
      await page.locator(".strength").waitFor();
      await page.waitForTimeout(250); // its colour is on the way
      assert.deepEqual(await accessibilityProblems(page), [], `the meter for "${password}"`);
    }
    await page.getByRole("switch", { name: "Reactive UI" }).click();
    await page.locator(".strength").waitFor({ state: "detached" });
    assert.deepEqual((await motion(page)).arriving, Array(5).fill("none"));
  });

  it("holds still for whoever has asked the system for less motion", async () => {
    const page = await withVault({ reducedMotion: "reduce" });
    await page.getByRole("switch", { name: "Reactive UI" }).click();
    await goTo(page, "Check and export");
    assert.deepEqual(await press(page), { arriving: ["none", "none"], light: "", ripples: 0 });
    const release = await holdVault(page);
    await goTo(page, "Files");
    await page.getByLabel("Upload files").setInputFiles(fileIn(dir, "still.bin", randomBytes(1000)));
    await page.locator(".lockmark[data-state=working]").waitFor();
    // Not one thing on the page is on the move, and the lock looks like one at work all the same.
    assert.deepEqual(await page.evaluate(() => document.getAnimations().map((animation) => (animation as CSSAnimation).animationName ?? "a transition")), []);
    assert.notEqual(await page.locator(".rail .lm-ticks").evaluate((dial) => getComputedStyle(dial).transform), "none");
    await release();
  });
});

describe("small things", () => {
  it("a password can be looked at, and is covered again when it has been used", async () => {
    const page = await withVault();
    await goTo(page, "Security");
    const field = page.getByLabel("Password for the backup", { exact: true });
    const eye = page.locator(".split").getByRole("button", { name: "Show password" }).first();
    await field.fill("a backup password");
    assert.equal(await field.getAttribute("type"), "password");
    await eye.click();
    assert.equal(await field.getAttribute("type"), "text");
    // Some browsers send what is in a plain field to a server to have its spelling checked.
    assert.deepEqual([await field.getAttribute("spellcheck"), await field.getAttribute("autocapitalize")], ["false", "none"]);
    assert.equal(await eye.getAttribute("aria-pressed"), "true");
    await page.getByLabel("Password for the backup again").fill("a backup password");
    await Promise.all([page.waitForEvent("download"), button(page, "Save a key backup").click()]);
    await page.getByText(/^Key backup saved/).waitFor();
    assert.deepEqual([await field.inputValue(), await field.getAttribute("type")], ["", "password"]);
  });

  it("the phrase is printed in black on white, without anything to press", async () => {
    const page = await openConsole(await newProfile(base));
    await button(page, /^This browser/).click();
    await page.getByLabel("Password for the new vault").fill(PASSWORD);
    await page.getByLabel("The same again").fill(PASSWORD);
    await button(page, "Create vault").click();
    await button(page, "Show the phrase").click();
    await page.emulateMedia({ media: "print" });
    const paper = await page.evaluate(() => ({
      ink: [...new Set([...document.querySelectorAll(".phrase h1, .phrase .word, .phrase .n, .fingerprint")].map((one) => getComputedStyle(one).color))],
      words: [...document.querySelectorAll<HTMLElement>(".phrase .word")].filter((word) => word.checkVisibility()).length,
      buttons: [...document.querySelectorAll<HTMLElement>("button")].filter((one) => one.checkVisibility()).length,
      behind: getComputedStyle(document.body, "::before").display,
    }));
    assert.deepEqual(paper, { ink: ["rgb(0, 0, 0)"], words: 24, buttons: 0, behind: "none" });
  });

  it("the row that was ticked stays where it is when the bar comes up, and so does the next one", async () => {
    const page = await withVault();
    await upload(page, Array.from({ length: 30 }, (_, i) => fileIn(dir, `steady/${String(i).padStart(2, "0")}.txt`, "x")));
    await dismissToasts(page);
    const top = async (name: string) => Math.round((await row(page, name).boundingBox())!.y);
    const before = [await top("03.txt"), await top("04.txt")];
    await row(page, "03.txt").getByRole("checkbox").check();
    await page.getByRole("group", { name: "Selection" }).waitFor();
    assert.deepEqual([await top("03.txt"), await top("04.txt")], before);
    await row(page, "03.txt").getByRole("checkbox").uncheck();
    await page.getByRole("group", { name: "Selection" }).waitFor({ state: "detached" });
    assert.deepEqual([await top("03.txt"), await top("04.txt")], before);

    // Only then. Whoever scrolls on and lets go of them all stays where they are.
    await row(page, "03.txt").getByRole("checkbox").check();
    await row(page, "04.txt").getByRole("checkbox").check();
    await page.evaluate(() => scrollBy(0, 700));
    const there = await top("20.txt");
    await button(page, "Clear").click();
    await page.getByRole("group", { name: "Selection" }).waitFor({ state: "detached" });
    assert.ok(Math.abs((await top("20.txt")) - there) < 100, `the page went from ${there} to ${await top("20.txt")}`);
  });

  it("what is running does not lie on the last row, nor on what the page has to say", async () => {
    const page = await withVault();
    await upload(page, Array.from({ length: 30 }, (_, i) => fileIn(dir, `last/${String(i).padStart(2, "0")}.txt`, "x")));
    await dismissToasts(page);
    const release = await holdVault(page);
    await rowAction(page, "05.txt", "Delete");
    await page.getByLabel("Upload files").setInputFiles(fileIn(dir, "later.txt", "x"));
    const running = page.getByRole("complementary", { name: "Running" });
    await running.waitFor();
    await page.evaluate(() => scrollTo(0, 1e6));
    const bar = (await running.boundingBox())!;
    const last = (await row(page, "29.txt").boundingBox())!;
    assert.ok(last.y + last.height <= bar.y, `the last row ends at ${last.y + last.height}, the bar begins at ${bar.y}`);
    await release();
    await page.getByText("Stored 1 file.").waitFor();
    await running.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--jobbar")), "");
  });
});

it("made the browser complain about nothing", () => assert.deepEqual(complaints, []));
