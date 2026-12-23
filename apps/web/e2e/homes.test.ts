/** Where a vault lives, and that it is still there afterwards. */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { before, describe, it } from "node:test";

import type { BrowserContext, Page } from "playwright-core";

import {
  PASSWORD,
  button,
  complaints,
  createVault,
  fileIn,
  goTo,
  lock,
  names,
  newProfile,
  openConsole,
  rowAction,
  savedProfile,
  startServer,
  tempDir,
  unlock,
  upload,
} from "./harness.ts";

let base = "";
const dir = tempDir();
const photo = randomBytes(3_000_000);
const photoFile = fileIn(dir, "写真 été.jpg", photo);
const noteFile = fileIn(dir, "note.txt", "hello");

before(async () => {
  base = await startServer();
});

async function download(page: Page, name: string): Promise<Buffer> {
  const [file] = await Promise.all([page.waitForEvent("download"), rowAction(page, name, "Save to this device")]);
  return readFileSync(await file.path());
}

/** A new profile with a vault in the browser's storage, unlocked. */
async function withVault(password = PASSWORD): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newProfile(base);
  const page = await openConsole(context);
  await button(page, /^This browser/).click();
  await createVault(page, password);
  return { context, page };
}

/**
 * Stands in for the folder picker, which no test can answer. The folder comes from the browser's own storage
 * and is the same kind of object. `ask` makes it want a click after a reload, the way a real one does.
 */
async function withFolderPicker(context: BrowserContext, ask = false): Promise<void> {
  await context.addInitScript((ask) => {
    if (!window.isSecureContext) return; // the empty page every tab starts with
    const picked = async () => (await navigator.storage.getDirectory()).getDirectoryHandle(localStorage.getItem("test.pick") ?? "Vault folder", { create: true });
    Object.assign(window, { showDirectoryPicker: picked });
    let granted = !ask;
    Object.assign(FileSystemHandle.prototype, {
      queryPermission: async () => (granted || !performance.getEntriesByType("navigation").some((n) => (n as PerformanceNavigationTiming).type === "reload") ? "granted" : "prompt"),
      requestPermission: async () => {
        granted = navigator.userActivation.isActive;
        return granted ? "granted" : "denied";
      },
    });
  }, ask);
}

describe("a vault in this browser", () => {
  it("is there after a reload, with the same bytes in it", async () => {
    const { page } = await withVault();
    assert.equal(await upload(page, [photoFile, noteFile]), "Stored 2 files.");
    await page.reload();
    await unlock(page);
    assert.deepEqual(await names(page), ["note.txt", "写真 été.jpg"]);
    assert.ok((await download(page, "写真 été.jpg")).equals(photo));
  });

  it("is there after the browser was closed and started again", async () => {
    const profile = tempDir();
    const first = await savedProfile(base, profile);
    const page = await openConsole(first);
    await button(page, /^This browser/).click();
    await createVault(page);
    await upload(page, noteFile);
    await first.close();

    const second = await savedProfile(base, profile);
    const again = await openConsole(second);
    await unlock(again);
    assert.deepEqual(await names(again), ["note.txt"]);
    await second.close();
  });

  it("stays open to its password whatever is clicked on the way", async () => {
    const { page } = await withVault();
    await upload(page, noteFile);
    await lock(page);
    for (let i = 0; i < 3; i++) await button(page, /^My vault/).click();
    await unlock(page);
    assert.deepEqual(await names(page), ["note.txt"]);
  });

  it("says that the browser may delete it, until the browser agrees to keep it", async () => {
    const { context, page } = await withVault();
    await page.getByText(/the browser may delete it when space runs low/).waitFor();
    await button(page, "Ask the browser to keep it").click();
    await page.getByText(/The browser did not agree/).waitFor();

    await context.addInitScript(() => {
      if (window.isSecureContext) Object.assign(StorageManager.prototype, { persist: async () => true });
    });
    await page.reload();
    await unlock(page);
    await button(page, "Ask the browser to keep it").click();
    await page.getByText(/the browser may delete it/).waitFor({ state: "detached" });
  });

  it("is never offered to be created again", async () => {
    const { page } = await withVault();
    await lock(page);
    await page.getByLabel("Password", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("Password for the new vault").count(), 0);
    assert.equal(await button(page, "Create vault").count(), 0);
  });

  it("is opened by the phrase as well, pasted as a numbered list", async () => {
    const context = await newProfile(base);
    const page = await openConsole(context);
    await button(page, /^This browser/).click();
    const phrase = await createVault(page);
    await lock(page);
    await button(page, "Use the recovery phrase").click();
    await page.getByLabel("Recovery phrase").fill(phrase.split(" ").map((word, i) => `${i + 1}. ${word}`).join("\n"));
    await page.getByText(/^Complete\. Check value/).waitFor();
    await button(page, "Unlock").click();
    await button(page, "Lock").waitFor();
  });

  it("refuses a wrong password and says that it is the password", async () => {
    const { page } = await withVault();
    await lock(page);
    await page.getByLabel("Password", { exact: true }).fill("not the password");
    await button(page, "Unlock").click();
    await page.getByRole("alert").getByText("That is not the password of this vault.").waitFor();
    await unlock(page);
  });

  it("wants a password of some length, typed twice", async () => {
    const page = await openConsole(await newProfile(base));
    await button(page, /^This browser/).click();
    for (const [one, two, words] of [
      ["1234567", "1234567", "Use at least 8 characters."],
      ["12345678", "12345679", "The two passwords are not the same."],
    ] as const) {
      await page.getByLabel("Password for the new vault").fill(one);
      await page.getByLabel("The same again").fill(two);
      await button(page, "Create vault").click();
      await page.getByRole("alert").getByText(words).waitFor();
    }
  });

  it("is deleted for good when its name is typed, and only then", async () => {
    const { page } = await withVault();
    await lock(page);
    await button(page, "More about My vault").click();
    await page.getByRole("menuitem", { name: "Delete vault" }).click();
    const dialog = page.getByRole("dialog");
    assert.equal(await dialog.getByRole("button", { name: "Delete vault" }).isDisabled(), true);
    await dialog.getByLabel("Type My vault to delete it").fill("My vault");
    await dialog.getByRole("button", { name: "Delete vault" }).click();
    await page.getByRole("heading", { name: "Where should your vault be?" }).waitFor();
    const left = await page.evaluate(async () => {
      const vaults = await (await navigator.storage.getDirectory()).getDirectoryHandle("vaults");
      const out = [];
      for await (const name of vaults.keys()) out.push(name);
      return out;
    });
    assert.deepEqual(left, []);
  });

  it("comes back on the list when only the list was lost", async () => {
    const { page } = await withVault();
    await upload(page, noteFile);
    for (const damage of ["localStorage.clear()", `localStorage.setItem("obscura.buckets.v1", "{")`]) {
      await page.evaluate(damage);
      await page.reload();
      await button(page, /^Vault in this browser/).click();
      await unlock(page);
      assert.deepEqual(await names(page), ["note.txt"]);
    }
  });

  it("is not taken for a new one when the browser has cleared its storage", async () => {
    const { page } = await withVault();
    await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry("vaults", { recursive: true }));
    await page.reload();
    await page.getByRole("alert").getByText(/no longer has this vault/).waitFor();
    assert.equal(await page.getByLabel("Password for the new vault").count(), 0);
  });
});

describe("a vault in a folder", () => {
  it("is there after a reload, and the folder is named", async () => {
    const context = await newProfile(base);
    await withFolderPicker(context);
    const page = await openConsole(context);
    await button(page, /^A folder on this computer/).click();
    await createVault(page);
    await page.getByText("Folder “Vault folder” on this computer").waitFor();
    await upload(page, noteFile);
    await page.reload();
    await unlock(page);
    assert.deepEqual(await names(page), ["note.txt"]);
  });

  it("asks for one click when the browser wants permission again", async () => {
    const context = await newProfile(base);
    await withFolderPicker(context, true);
    const page = await openConsole(context);
    await button(page, /^A folder on this computer/).click();
    await createVault(page);
    await page.reload();
    await button(page, "Allow access").click();
    await unlock(page);
  });

  it("is found in a folder that another client has filled, and is not on the list twice", async () => {
    const context = await newProfile(base);
    await withFolderPicker(context);
    const page = await openConsole(context);
    await button(page, /^A folder on this computer/).click();
    await createVault(page);
    await lock(page);
    await button(page, "Add a vault").click();
    await button(page, /^A folder on this computer/).click();
    await page.getByText("That folder is on the list already, as “Vault folder”.").waitFor();
    assert.equal(await page.locator(".vaults > li").count(), 1);

    // The same folder on a computer that does not know it yet.
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await button(page, /^A folder on this computer/).click();
    await unlock(page);
  });

  it("does not spread out among other files", async () => {
    const context = await newProfile(base);
    await withFolderPicker(context);
    const page = await openConsole(context);
    await page.evaluate(async () => {
      const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle("Vault folder", { create: true });
      await folder.getFileHandle("taxes.pdf", { create: true });
      await folder.getFileHandle("desktop.ini", { create: true });
    });
    await button(page, /^A folder on this computer/).click();
    await page.getByRole("dialog", { name: "“Vault folder” has other files in it" }).waitFor();
    await button(page, "Make a folder").click();
    await createVault(page);
    const top = await page.evaluate(async () => {
      const out = [];
      for await (const name of (await (await navigator.storage.getDirectory()).getDirectoryHandle("Vault folder")).keys()) out.push(name);
      return out.sort();
    });
    assert.deepEqual(top, ["Obscura vault", "desktop.ini", "taxes.pdf"]);
  });

  it("is reported missing, not empty, when the folder is gone or was replaced", async () => {
    const context = await newProfile(base);
    await withFolderPicker(context);
    const page = await openConsole(context);
    await button(page, /^A folder on this computer/).click();
    await createVault(page);
    await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry("Vault folder", { recursive: true }));
    await page.reload();
    await page.getByRole("alert").getByText(/The folder "Vault folder" is not there any more/).waitFor();

    await page.evaluate(async () => (await navigator.storage.getDirectory()).getDirectoryHandle("Vault folder", { create: true }));
    await button(page, "Try again").click();
    await page.getByRole("alert").getByText(/The vault that was here is gone/).waitFor();
    assert.equal(await page.getByLabel("Password for the new vault").count(), 0);
    await button(page, "Create a new vault here").click();
    await createVault(page);
  });

  it("is not offered a new vault when the vault file is missing, damaged or too new", async () => {
    const context = await newProfile(base);
    await withFolderPicker(context);
    const page = await openConsole(context);
    await button(page, /^A folder on this computer/).click();
    await createVault(page);
    for (const [content, words] of [
      ["", /the vault file with their keys is missing/],
      ["{ not json", /The vault file is damaged/],
      [`{"format":"OBSCURA-1","version":2}`, /made by a newer version/],
    ] as const) {
      await page.evaluate(async (content) => {
        const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle("Vault folder");
        const file = await (await folder.getFileHandle("vault.obscura.json", { create: true })).createWritable();
        await file.write(content);
        await file.close();
      }, content);
      await page.reload();
      await page.getByRole("alert").getByText(words).waitFor();
      assert.equal(await page.getByLabel("Password for the new vault").count(), 0);
      assert.equal(await page.getByLabel("Password", { exact: true }).count(), 0);
    }
  });
});

describe("a trial vault", () => {
  it("survives being locked, and is not left without a warning", async () => {
    const context = await newProfile(base);
    const page = await openConsole(context);
    await button(page, /^Try it out/).click();
    await createVault(page);
    await upload(page, noteFile);
    await lock(page);
    await unlock(page);
    assert.deepEqual(await names(page), ["note.txt"]);

    const asked: string[] = [];
    page.on("dialog", (dialog) => {
      asked.push(dialog.type());
      void dialog.dismiss();
    });
    await page.close({ runBeforeUnload: true });
    await page.waitForTimeout(300);
    assert.deepEqual(asked, ["beforeunload"]);
    assert.equal(page.isClosed(), false);

    await lock(page);
    await button(page, /^This browser/).click();
    await page.getByRole("dialog", { name: "Delete the trial vault?" }).waitFor();
    await button(page, "Cancel").click();
    await unlock(page);
    assert.deepEqual(await names(page), ["note.txt"], "it was only asked about, and is still there");
  });
});

describe("two vaults", () => {
  it("are added with one click each, and files stay in the one they were stored in", async () => {
    const { page } = await withVault("first password");
    await upload(page, noteFile);
    await lock(page);
    await button(page, "Add a vault").click();
    await button(page, /^This browser/).click();
    await createVault(page, "second password");
    await page.getByRole("heading", { name: "My vault 2" }).waitFor();
    assert.deepEqual(await names(page), []);
    await lock(page);
    await button(page, /^My vault In/).click();
    await page.getByLabel("Password", { exact: true }).fill("second password");
    await button(page, "Unlock").click();
    await page.getByRole("alert").waitFor();
    await unlock(page, "first password");
    assert.deepEqual(await names(page), ["note.txt"]);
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
    await page.getByRole("progressbar").waitFor();
    await button(page, "Lock").click();
    await button(page, "Stop and lock").click();
    await button(page, /^My vault 2/).click();
    await unlock(page, "shared password");
    await page.waitForTimeout(1000);
    await page.reload();
    await unlock(page, "shared password");
    assert.deepEqual(await names(page), [], "files of the private vault in the shared one");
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
        const frame = () => new Promise(requestAnimationFrame);
        for (const name of wanted) {
          const row = [...document.querySelectorAll(".entries li")].find((row) => row.querySelector(".label")!.textContent === name)!;
          row.querySelector<HTMLButtonElement>(".menu > button")!.click();
          await frame();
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
    assert.deepEqual(await names(page), []);
    await goTo(page, "Trash");
    await page.locator(".entries li").first().waitFor();
    assert.equal(await page.getByRole("button", { name: "Restore" }).count(), 16);
  });

  it("do not bring an old password back", async () => {
    const { context, page } = await withVault("the first one");
    const other = await openConsole(context);
    await unlock(other, "the first one");
    const keys = async (tab: Page) => {
      await button(tab, "Menu").click();
      await tab.getByRole("menuitem", { name: /keys/i }).click();
    };
    await keys(other);
    await other.getByPlaceholder("Current password").fill("the first one");
    await other.getByPlaceholder("New password", { exact: true }).fill("the second one");
    await other.getByPlaceholder("Repeat new password").fill("the second one");
    await button(other, "Change").click();
    await other.getByText(/^Password changed/).first().waitFor();

    // This tab was unlocked before that, and now changes something else about the keys.
    await keys(page);
    await button(page, "Issue a new recovery phrase").click();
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
