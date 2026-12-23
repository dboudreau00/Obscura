/** Several vaults, and one vault in several tabs: nothing goes to the wrong one, and nothing gets lost. */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";

import type { BrowserContext, Page } from "playwright-core";

import {
  PASSWORD,
  button,
  complaints,
  createVault,
  expectNames,
  fileIn,
  goTo,
  holdVault,
  lock,
  names,
  newProfile,
  openConsole,
  startServer,
  tempDir,
  unlock,
  upload,
} from "./harness.ts";

let base = "";
const dir = tempDir();
const noteFile = fileIn(dir, "note.txt", "hello");

before(async () => {
  base = await startServer();
});

/** A new profile with a vault in the browser's storage, unlocked. */
async function withVault(password = PASSWORD): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newProfile(base);
  const page = await openConsole(context);
  await button(page, /^This browser/).click();
  await createVault(page, password);
  return { context, page };
}

describe("two vaults", () => {
  it("are added with one click each, and files stay in the one they were stored in", async () => {
    const { page } = await withVault("first password");
    await upload(page, noteFile);
    await lock(page);
    await button(page, "Add a vault").click();
    await button(page, /^This browser/).click();
    await createVault(page, "second password");
    await page.getByRole("heading", { name: "My vault 2" }).waitFor();
    await expectNames(page, []);
    await lock(page);
    await button(page, /^My vault In/).click();
    await page.getByLabel("Password", { exact: true }).fill("second password");
    await button(page, "Unlock").click();
    await page.getByRole("alert").waitFor();
    await unlock(page, "first password");
    await expectNames(page, ["note.txt"]);
  });

  it("never mix, not even when the vault is changed in the middle of an upload", async () => {
    const { page } = await withVault("private password");
    await lock(page);
    await button(page, "Add a vault").click();
    await button(page, /^This browser/).click();
    await createVault(page, "shared password");
    await lock(page);
    await button(page, /^My vault In/).click();
    await unlock(page, "private password");

    const many = Array.from({ length: 12 }, (_, i) => fileIn(dir, `medical-${i}.bin`, randomBytes(6_000_000)));
    await page.getByLabel("Upload files").setInputFiles(many);
    await page.waitForFunction(() => Number(/^(\d+) of 12/.exec(document.querySelector(".jobbar .numbers")?.textContent ?? "")?.[1]) > 1);
    // From here on the next file waits, over the change of vaults and until the other one is open.
    const release = await holdVault(page);
    await button(page, "Lock").click();
    await button(page, "Stop and lock").click();
    await button(page, /^My vault 2/).click();
    await unlock(page, "shared password");
    await release();
    await page.waitForTimeout(1000);
    await page.reload();
    await unlock(page, "shared password");
    await expectNames(page, []);
    await lock(page);
    await button(page, /^My vault In/).click();
    await unlock(page, "private password");
    const stored = await names(page);
    assert.ok(stored.length > 0 && stored.length < 12, `${stored.length} of 12 stored, so the upload was not interrupted`);
  });
});

describe("two tabs", () => {
  it("lose none of each other's files, folders and trash", async () => {
    const { context, page } = await withVault();
    const other = await openConsole(context);
    await unlock(other);
    const files = Array.from({ length: 8 }, (_, i) => fileIn(dir, `both/photo-${i}.jpg`, randomBytes(20_000)));
    await Promise.all([upload(page, files), upload(other, files)]);
    await page.reload();
    await unlock(page);
    assert.equal((await names(page)).length, 16, "same names from two tabs must both be kept");

    // Every row in both tabs at once: eight here, eight there.
    await other.reload();
    await unlock(other);
    const clicks = async (tab: Page, from: number) => {
      const rows = await names(tab);
      // One after the other without waiting for any of them, the way a hurried person does it.
      await tab.evaluate(async (wanted) => {
        for (const name of wanted) {
          const row = [...document.querySelectorAll(".entries li")].find((row) => row.querySelector(".label")!.textContent === name)!;
          row.querySelector<HTMLButtonElement>(".menu > button")!.click();
          await new Promise((resolve) => setTimeout(resolve)); // the menu is drawn
          [...row.querySelectorAll<HTMLButtonElement>("[role=menuitem]")].at(-1)!.click();
        }
      }, rows.slice(from, from + 8));
    };
    await Promise.all([clicks(page, 0), clicks(other, 8)]);
    await page.waitForFunction(() => document.querySelectorAll(".toast").length > 0);
    await other.waitForFunction(() => document.querySelectorAll(".toast").length > 0);
    await page.waitForTimeout(1500);
    await page.reload();
    await unlock(page);
    await expectNames(page, []);
    await goTo(page, "Trash");
    await page.locator(".entries li").first().waitFor();
    assert.equal(await page.getByRole("button", { name: "Restore" }).count(), 16);
  });

  it("do not bring an old password back", async () => {
    const { context, page } = await withVault("the first one");
    const other = await openConsole(context);
    await unlock(other, "the first one");
    await goTo(other, "Security");
    await other.getByLabel("Current password").fill("the first one");
    await other.getByLabel("New password", { exact: true }).fill("the second one");
    await other.getByLabel("New password again").fill("the second one");
    await button(other, "Change password").click();
    await other.getByText(/^Password changed/).waitFor();

    // This tab was unlocked before that, and now changes something else about the keys.
    await goTo(page, "Security");
    await button(page, "Make a new phrase").click();
    await page.getByRole("dialog").getByRole("button", { name: "Make a new phrase" }).click();
    await page.getByRole("heading", { name: "Your new recovery phrase" }).waitFor();
    page.on("dialog", (dialog) => void dialog.accept());
    await page.reload();
    await page.getByLabel("Password", { exact: true }).fill("the first one");
    await button(page, "Unlock").click();
    await page.getByRole("alert").getByText(/not the password/).waitFor();
    await unlock(page, "the second one");
  });
});

it("made the browser complain about nothing", () => assert.deepEqual(complaints, []));
