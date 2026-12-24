/** Who gets in, and how to get everything back on a bad day. */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { before, describe, it } from "node:test";

import { ZipReader, bytesSource } from "@obscura/crypto-core";
import type { BrowserContext, Page } from "playwright-core";

import {
  PASSWORD,
  accessibilityProblems,
  button,
  complaints,
  createVault,
  expectNames,
  fileIn,
  goTo,
  holdVault,
  lock,
  newProfile,
  openConsole,
  passPhrase,
  row,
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

async function withVault(
  options: object = {},
  prepare?: (context: BrowserContext) => Promise<void>,
): Promise<{ context: BrowserContext; page: Page; phrase: string }> {
  const context = await newProfile(base, options);
  await prepare?.(context);
  const page = await openConsole(context);
  await button(page, /^This browser/).click();
  const phrase = await createVault(page);
  return { context, page, phrase };
}

const refused = async (page: Page, words: string | RegExp) => page.getByRole("alert").getByText(words).waitFor();

async function unlockWithPhrase(page: Page, phrase: string): Promise<void> {
  await button(page, "Use the recovery phrase").click();
  await page.getByLabel("Recovery phrase", { exact: true }).fill(phrase);
  await button(page, "Unlock").click();
}

/** Put something else in place of the vault file in the browser's storage, or nothing. Answers what was there. */
const swapVaultFile = (page: Page, content: string | null) =>
  page.evaluate(async (content) => {
    const vaults = await (await navigator.storage.getDirectory()).getDirectoryHandle("vaults");
    let before = "";
    for await (const vault of vaults.values()) {
      const folder = vault as FileSystemDirectoryHandle;
      const handle = await folder.getFileHandle("vault.obscura.json", { create: true });
      before = await (await handle.getFile()).text();
      if (content === null) await folder.removeEntry("vault.obscura.json");
      else {
        const file = await handle.createWritable();
        await file.write(content);
        await file.close();
      }
    }
    return before;
  }, content);

async function saveBackup(page: Page, protection: RegExp, fill?: () => Promise<void>): Promise<string> {
  await goTo(page, "Security");
  await page.getByLabel(protection).check();
  await fill?.();
  const [file] = await Promise.all([page.waitForEvent("download"), button(page, "Save a key backup").click()]);
  await page.getByText("Key backup saved.").first().waitFor();
  assert.match(file.suggestedFilename(), /^obscura-key-backup-\d{4}-\d\d-\d\d\.json$/);
  return file.path();
}

async function restore(page: Page, backup: string, confirm = "Restore"): Promise<void> {
  await button(page, "Restore from a key backup").click();
  await page.getByLabel("Choose the key backup").setInputFiles({ name: "backup.json", mimeType: "application/json", buffer: readFileSync(backup) });
  await page.getByText(/^backup\.json, made on/).waitFor();
  await page.getByRole("dialog").getByRole("button", { name: confirm, exact: true }).click();
}

describe("the password", () => {
  it("is changed for the current one, and the old one is refused from then on", async () => {
    const { page } = await withVault();
    await goTo(page, "Security");
    const change = async (current: string, next: string, again = next) => {
      await page.getByLabel("Current password").fill(current);
      await page.getByLabel("New password", { exact: true }).fill(next);
      await page.getByLabel("New password again").fill(again);
      await button(page, "Change password").click();
    };
    await change(PASSWORD, "short");
    await refused(page, "Use at least 8 characters.");
    await change(PASSWORD, "a new password", "another password");
    await refused(page, "The two passwords are not the same.");
    await change("not the password", "a new password");
    await refused(page, "That is not the current password.");
    await change(PASSWORD, "a new password");
    await page.getByText("Password changed.").waitFor();
    await lock(page);
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await button(page, "Unlock").click();
    await refused(page, "That is not the password of this vault.");
    await unlock(page, "a new password");
  });

  it("can be replaced by somebody who has forgotten it and has the phrase", async () => {
    const { page, phrase } = await withVault();
    await lock(page);
    await unlockWithPhrase(page, phrase);
    await goTo(page, "Security");
    await button(page, "I have forgotten the current password").click();
    await page.getByLabel("Recovery phrase", { exact: true }).fill(phrase);
    await page.getByLabel("New password", { exact: true }).fill("a password again");
    await page.getByLabel("New password again").fill("a password again");
    await button(page, "Change password").click();
    await page.getByText("Password changed.").waitFor();
    await lock(page);
    await unlock(page, "a password again");
  });
});

describe("the phrase", () => {
  it("is replaced by a new one, and the old one stops working", async () => {
    const { page, phrase } = await withVault();
    await goTo(page, "Security");
    await button(page, "Make a new phrase").click();
    await page.getByRole("dialog").getByRole("button", { name: "Make a new phrase" }).click();
    await page.getByRole("heading", { name: "Your new recovery phrase" }).waitFor();
    const next = await passPhrase(page);
    assert.notEqual(next, phrase);
    await lock(page);
    await unlockWithPhrase(page, phrase);
    await refused(page, "That is a valid phrase, but not the one of this vault.");
    await page.getByLabel("Recovery phrase", { exact: true }).fill(next);
    await button(page, "Unlock").click();
    await button(page, "Lock").waitFor();
  });

  const reminder = (page: Page) => page.getByText("Nobody has confirmed the recovery phrase of this vault.");

  it("that was shown and never confirmed is brought up again until there is one", async () => {
    const context = await newProfile(base);
    const first = await openConsole(context);
    await button(first, /^This browser/).click();
    await first.getByLabel("Password for the new vault").fill(PASSWORD);
    await first.getByLabel("The same again").fill(PASSWORD);
    await button(first, "Create vault").click();
    await button(first, "Show the phrase").click();
    await first.close();

    const page = await openConsole(context);
    await unlock(page);
    await reminder(page).waitFor();
    await button(page, "Go to the phrase").click();
    await button(page, "Make a new phrase").click();
    await page.getByRole("dialog").getByRole("button", { name: "Make a new phrase" }).click();
    await page.getByRole("heading", { name: "Your new recovery phrase" }).waitFor();
    await page.reload();
    await unlock(page);
    await reminder(page).waitFor();

    await button(page, "Go to the phrase").click();
    await button(page, "Make a new phrase").click();
    await page.getByRole("dialog").getByRole("button", { name: "Make a new phrase" }).click();
    const phrase = await passPhrase(page);
    assert.equal(await reminder(page).count(), 0);
    await lock(page);
    await unlockWithPhrase(page, phrase);
    await button(page, "Lock").waitFor();
    assert.equal(await reminder(page).count(), 0);
  });

  it("is not brought up when somebody has just opened the vault with it", async () => {
    const context = await newProfile(base);
    const first = await openConsole(context);
    await button(first, /^This browser/).click();
    await first.getByLabel("Password for the new vault").fill(PASSWORD);
    await first.getByLabel("The same again").fill(PASSWORD);
    await button(first, "Create vault").click();
    await button(first, "Show the phrase").click();
    const words = (await first.locator(".phrase-word .word").allInnerTexts()).join(" ");
    await first.close();

    const page = await openConsole(context);
    await unlockWithPhrase(page, words);
    await button(page, "Lock").waitFor();
    assert.equal(await reminder(page).count(), 0);
    await lock(page);
    await unlock(page);
    assert.equal(await reminder(page).count(), 0);
  });
});

describe("passkeys", () => {
  async function authenticator(context: BrowserContext, page: Page, more: object = {}) {
    const session = await context.newCDPSession(page);
    await session.send("WebAuthn.enable");
    const add = async (options: object = {}) =>
      (
        await session.send("WebAuthn.addVirtualAuthenticator", {
          options: {
            protocol: "ctap2",
            ctap2Version: "ctap2_1",
            transport: "internal",
            hasResidentKey: true,
            hasUserVerification: true,
            isUserVerified: true,
            hasPrf: true,
            automaticPresenceSimulation: true,
            ...more,
            ...options,
          },
        })
      ).authenticatorId;
    return { session, add };
  }
  const addPasskey = async (page: Page, name: string) => {
    await goTo(page, "Security");
    await button(page, "Add a passkey").click();
    await page.getByLabel("Name for this passkey").fill(name);
    await button(page, "Continue").click();
  };

  it("open the vault without an account, and go on doing so after the password was changed", async () => {
    const { context, page } = await withVault();
    const requests: string[] = [];
    page.on("request", (request) => request.url().includes("/v1/") && requests.push(request.url()));
    const { add } = await authenticator(context, page);
    await add();
    await upload(page, noteFile);
    await addPasskey(page, "My laptop");
    await row(page, "My laptop").waitFor();
    // In the same session, which used to throw the passkey away again.
    await page.getByLabel("Current password").fill(PASSWORD);
    await page.getByLabel("New password", { exact: true }).fill("changed afterwards");
    await page.getByLabel("New password again").fill("changed afterwards");
    await button(page, "Change password").click();
    await page.getByText("Password changed.").waitFor();
    await lock(page);
    await button(page, "Use a passkey").click();
    await button(page, "Lock").waitFor();
    await expectNames(page, ["note.txt"]);
    assert.deepEqual(requests, []);

    // One per device.
    await addPasskey(page, "Once more");
    await refused(page, "There is a passkey for this vault on that device already.");
    await button(page, "Cancel").click();

    await row(page, "My laptop").getByRole("button", { name: "Remove" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await row(page, "My laptop").waitFor({ state: "detached" });
    await lock(page);
    await page.getByLabel("Password", { exact: true }).waitFor();
    assert.equal(await button(page, "Use a passkey").count(), 0);
  });

  it("find the right key when there are several", async () => {
    const { context, page } = await withVault();
    const { session, add } = await authenticator(context, page, { transport: "usb" });
    const first = await add();
    await addPasskey(page, "Key one");
    await row(page, "Key one").waitFor();
    const { credentials } = await session.send("WebAuthn.getCredentials", { authenticatorId: first });
    await session.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: first });
    const second = await add();
    await addPasskey(page, "Key two");
    await row(page, "Key two").waitFor();
    assert.equal(credentials.length, 1);
    await lock(page);
    await button(page, "Use a passkey").click(); // only the second one is plugged in
    await button(page, "Lock").waitFor();
    await lock(page);
    await session.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: second });
    await session.send("WebAuthn.setUserVerified", { authenticatorId: await add(), isUserVerified: true });
    await button(page, "Use a passkey").click();
    await refused(page, "The passkey was not confirmed. Nothing was changed.");
    await unlock(page);
  });

  it("are not added when they could not open a vault", async () => {
    const { context, page } = await withVault();
    const { add } = await authenticator(context, page, { hasPrf: false });
    await add();
    await addPasskey(page, "Useless");
    await refused(page, /not for opening a vault/);
    await button(page, "Cancel").click();
    await lock(page);
    await page.getByLabel("Password", { exact: true }).waitFor();
    assert.equal(await button(page, "Use a passkey").count(), 0);
  });
});

describe("a key backup", () => {
  it("brings a vault back whose vault file is lost or damaged", async () => {
    const { page, phrase } = await withVault();
    await upload(page, noteFile);
    const backup = await saveBackup(page, /^The recovery phrase$/, () => page.getByLabel("Recovery phrase", { exact: true }).fill(phrase));
    assert.ok(!readFileSync(backup, "utf8").includes("keyWraps"), "a sealed backup shows none of the keys");
    for (const damage of ["{ damaged", null]) {
      await lock(page);
      await swapVaultFile(page, damage);
      await page.reload();
      await refused(page, damage ? /The vault file is damaged/ : /the vault file with their keys is missing/);
      await button(page, "Restore from a key backup").click();
      await page.getByLabel("Choose the key backup").setInputFiles({ name: "holiday.json", mimeType: "application/json", buffer: Buffer.from("{}") });
      await refused(page, "That file is not an Obscura key backup.");
      await button(page, "Cancel").click();

      await button(page, "Restore from a key backup").click();
      await page.getByLabel("Choose the key backup").setInputFiles(backup);
      await page.getByLabel("The recovery phrase that seals the backup").fill(phrase);
      await page.getByRole("dialog").getByRole("button", { name: "Restore", exact: true }).click();
      await unlock(page);
      await expectNames(page, ["note.txt"]);
    }
  });

  it("does not go over a vault file that came back in the meantime", async () => {
    const { page } = await withVault();
    await upload(page, noteFile);
    const backup = await saveBackup(page, /^Nothing\./);
    await page.getByLabel("Current password").fill(PASSWORD);
    await page.getByLabel("New password", { exact: true }).fill("a later password");
    await page.getByLabel("New password again").fill("a later password");
    await button(page, "Change password").click();
    await page.getByText("Password changed.").waitFor();
    await lock(page);
    const current = await swapVaultFile(page, null);
    await page.reload();
    await refused(page, /the vault file with their keys is missing/);
    await button(page, "Restore from a key backup").click();
    await page.getByLabel("Choose the key backup").setInputFiles(backup);
    await page.getByText(/made on/).waitFor();
    await swapVaultFile(page, current); // the sync tool has caught up
    await page.getByRole("dialog").getByRole("button", { name: "Restore", exact: true }).click();
    await refused(page, "This vault has a vault file already, so nothing was changed. Try to unlock it first.");
    await button(page, "Cancel").click();
    await button(page, "Try again").click();
    await unlock(page, "a later password");
  });

  it("is only sealed with the phrase of this vault", async () => {
    const { page } = await withVault();
    const other = await withVault();
    await goTo(page, "Security");
    await page.getByLabel(/^The recovery phrase$/).check();
    await page.getByLabel("Recovery phrase", { exact: true }).fill(other.phrase);
    await button(page, "Save a key backup").click();
    await refused(page, "That is a valid phrase, but not the one of this vault.");
  });

  it("asks before it brings an old password back", async () => {
    const { page } = await withVault();
    const backup = await saveBackup(page, /^Nothing\./);
    await page.getByLabel("Current password").fill(PASSWORD);
    await page.getByLabel("New password", { exact: true }).fill("a later password");
    await page.getByLabel("New password again").fill("a later password");
    await button(page, "Change password").click();
    await page.getByText("Password changed.").waitFor();
    await lock(page);
    await button(page, "Restore from a key backup").click();
    await page.getByText(/brings back the password, the phrase and the passkeys from the day of the backup/).waitFor();
    await button(page, "Cancel").click();
    await unlock(page, "a later password");
    await lock(page);
    await restore(page, backup, "Replace the vault file");
    await page.getByRole("dialog").waitFor({ state: "detached" });
    await unlock(page, PASSWORD);
  });

  it("does not go into another vault, and says when it is in the wrong place", async () => {
    const { page } = await withVault();
    await upload(page, noteFile);
    const backup = await saveBackup(page, /^Nothing\./);
    await lock(page);
    await button(page, "Add a vault").click();
    await button(page, /^This browser/).click();
    await createVault(page, "the other vault");
    await lock(page);
    await button(page, "Restore from a key backup").click();
    await page.getByLabel("Choose the key backup").setInputFiles(backup);
    await refused(page, "This backup belongs to another vault than the one in this place.");
    assert.equal(await button(page, "Replace the vault file").isDisabled(), true);
    await button(page, "Cancel").click();

    await button(page, "Add a vault").click();
    await button(page, /^This browser/).click();
    await page.getByLabel("Password for the new vault").waitFor();
    await restore(page, backup);
    await unlock(page);
    await refused(page, /The files in this place belong to another vault/);
  });
});

describe("the automatic lock", () => {
  // Before the page, or its timers are real ones that no test can move.
  const withClock = () => withVault({}, (context) => context.clock.install());

  /** Locking takes the page a moment. Asking right after the clock was moved would always find an open vault. */
  const stillOpen = async (page: Page, why: string) => {
    await page.waitForTimeout(500);
    assert.equal(await button(page, "Lock").count(), 1, why);
  };

  it("locks a vault that nobody uses, not one that is used, and not one that is busy", async () => {
    const { page } = await withClock();
    await page.clock.runFor(14 * 60_000);
    await page.mouse.move(300, 300);
    await page.clock.runFor(14 * 60_000);
    await stillOpen(page, "somebody moved the mouse after 14 minutes");

    // An upload that cannot go on, as if another tab were busy with the keys all the time.
    const release = await holdVault(page);
    await page.getByLabel("Upload files").setInputFiles(noteFile);
    await page.getByRole("progressbar").waitFor();
    await page.clock.runFor(60 * 60_000);
    await stillOpen(page, "never in the middle of an upload");
    await release();
    await page.getByRole("progressbar").waitFor({ state: "detached" });
    // Slowly towards the end: the message goes away by itself, and a clock that runs on would take it along.
    await page.clock.runFor(14 * 60_000);
    await stillOpen(page, "14 minutes are not 15");
    const password = page.getByLabel("Password", { exact: true });
    for (let second = 0; second < 90 && (await password.count()) === 0; second++) {
      await page.clock.runFor(1_000);
      await page.waitForTimeout(50);
    }
    await password.waitFor();
    await page.getByText("Locked, because it was not used for a while.").waitFor();
  });

  it("goes by the time that was chosen, which is remembered", async () => {
    const { page } = await withClock();
    await goTo(page, "Security");
    await page.getByLabel("Lock this vault when it was not used for").selectOption({ label: "Never" });
    await page.clock.runFor(5 * 3600_000);
    await stillOpen(page, "never is never");
    await page.getByLabel("Lock this vault when it was not used for").selectOption({ label: "5 minutes" });
    await page.reload();
    await unlock(page);
    await page.clock.runFor(6 * 60_000);
    await page.getByLabel("Password", { exact: true }).waitFor();
  });
});

describe("check and export", () => {
  it("find a damaged file, name it, and take everything else out", async () => {
    const { page } = await withVault();
    const good = randomBytes(300_000);
    await upload(page, [fileIn(dir, "good.bin", good), fileIn(dir, "été.txt", "un été")]);
    await goTo(page, "Check and export");
    await button(page, "Quick check").click();
    await page.getByText("Everything is in order.").waitFor();
    await goTo(page, "Files");
    await upload(page, fileIn(dir, "bad.bin", randomBytes(70_000)));
    // One byte in the middle of the newest object, which only reading it can find.
    await page.evaluate(async () => {
      let newest: { handle: FileSystemFileHandle; at: number } | null = null;
      const walk = async (folder: FileSystemDirectoryHandle): Promise<void> => {
        for await (const [name, handle] of folder.entries()) {
          if (handle.kind === "directory") await walk(handle as FileSystemDirectoryHandle);
          else if (name.endsWith(".obs")) {
            const at = (await (handle as FileSystemFileHandle).getFile()).lastModified;
            if (!newest || at > newest.at) newest = { handle: handle as FileSystemFileHandle, at };
          }
        }
      };
      await walk(await navigator.storage.getDirectory());
      const { handle } = newest!;
      const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
      bytes[40_000]! ^= 1;
      const file = await handle.createWritable();
      await file.write(bytes);
      await file.close();
    });
    await goTo(page, "Check and export");
    await button(page, "Full check").click();
    await page.getByText("1 problem found.").waitFor();
    assert.match(await page.locator(".failures").innerText(), /^bad\.bin[^]*The contents do not decrypt/);

    const [file] = await Promise.all([page.waitForEvent("download"), button(page, "Export everything").click()]);
    await page.getByText(/^2 files exported, .*, 1 could not be read\.$/).waitFor();
    assert.match(file.suggestedFilename(), /^obscura-export-.*\.zip$/);
    const zip = await ZipReader.open(bytesSource(readFileSync(await file.path())));
    const { entries } = zip;
    const bytesOf = async (name: string) => Buffer.from(await zip.readEntry(entries.find((entry) => entry.name === name)!));
    assert.ok((await bytesOf("good.bin")).equals(good));
    assert.equal((await bytesOf("été.txt")).toString(), "un été");
    assert.ok(!entries.some((entry) => entry.name === "bad.bin"), "a damaged file is left out, not written half");
  });
});

describe("a check or an export that takes its time", () => {
  it("tells about it on the page somebody has gone to", async () => {
    const { page } = await withVault();
    const release = await holdVault(page);
    await page.getByLabel("Upload files").setInputFiles(noteFile); // and so the next one has to wait its turn
    await goTo(page, "Check and export");
    await button(page, "Export everything").click();
    await goTo(page, "Trash");
    const [file] = await Promise.all([page.waitForEvent("download"), release()]);
    assert.match(file.suggestedFilename(), /^obscura-export-.*\.zip$/);
    await page.getByText("The export is done.").waitFor();
    await button(page, "Show").click();
    await page.getByText(/^1 file exported, /).waitFor();
  });
});

describe("the look of things", () => {
  for (const [label, width, height] of [["wide", 1280, 860], ["phone", 390, 844]] as const) {
    it(`fits and passes the accessibility check: ${label}`, async () => {
      const { page } = await withVault({ viewport: { width, height } });
      const problems: string[] = [];
      const look = async (view: string) => {
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        if (wide > 0) problems.push(`${view}: ${wide} px too wide`);
        for (const problem of await accessibilityProblems(page)) problems.push(`${view}: ${problem}`);
      };
      if (width < 900) {
        await button(page, "Menu").click();
        await look("menu");
        await page.keyboard.press("Escape");
      }
      await goTo(page, "Security");
      await look("security");
      await page.getByLabel(/^The recovery phrase$/).check();
      await button(page, "I have forgotten the current password").click();
      await look("security with phrases");
      await button(page, "Add a passkey").click();
      await look("add a passkey");
      await page.keyboard.press("Escape");
      await goTo(page, "Check and export");
      await button(page, "Quick check").click();
      await page.getByText("Everything is in order.").waitFor();
      await look("check");
      await lock(page);
      await button(page, "Restore from a key backup").click();
      await look("restore");
      assert.deepEqual(problems, []);
    });
  }
});

it("made the browser complain about nothing", () => assert.deepEqual(complaints, []));
