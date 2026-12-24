/** The optional account: a copy of the locked keys, and everything around signing in. Against the real server. */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { before, describe, it } from "node:test";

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

const ACCOUNT_PASSWORD = "an account password";
let base = "";
const noteFile = fileIn(tempDir(), "note.txt", "hello");

before(async () => {
  base = await startServer();
});

let accounts = 0;
const newEmail = () => `person-${++accounts}@example.com`;

async function withVault(options: object = {}, at = base): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newProfile(at, options);
  const page = await openConsole(context);
  await button(page, /^This browser/).click();
  await createVault(page);
  return { context, page };
}

const refused = async (page: Page, words: string | RegExp) => page.getByRole("alert").getByText(words).waitFor();

async function createAccount(page: Page, email: string, password = ACCOUNT_PASSWORD, repeat = password): Promise<void> {
  await goTo(page, "Account");
  if (await button(page, "Create an account").count()) await button(page, "Create an account").click();
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password of the account").fill(password);
  await page.getByLabel("The same again").fill(repeat);
  await button(page, "Create account").click();
}

async function signIn(page: Page, email: string, password = ACCOUNT_PASSWORD): Promise<void> {
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password of the account").fill(password);
  await button(page, "Sign in").click();
}

const signedIn = (page: Page, email: string) => page.getByText(`Signed in as ${email}.`).waitFor();

async function changeVaultPassword(page: Page, current: string, next: string): Promise<void> {
  await goTo(page, "Security");
  await page.getByLabel("Current password").fill(current);
  await page.getByLabel("New password", { exact: true }).fill(next);
  await page.getByLabel("New password again").fill(next);
  await button(page, "Change password").click();
  await page.getByText("Password changed.").first().waitFor();
}

/** Take the vault file away, as a sync tool or an accident would. */
const loseVaultFile = (page: Page) =>
  page.evaluate(async () => {
    const vaults = await (await navigator.storage.getDirectory()).getDirectoryHandle("vaults");
    for await (const vault of vaults.values()) await (vault as FileSystemDirectoryHandle).removeEntry("vault.obscura.json").catch(() => {});
  });

/** What an authenticator app would show, a step further on when that one has been used up. */
function totp(secretBase32: string, step = 0): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secretBase32.replaceAll(" ", "")].map((char) => alphabet.indexOf(char).toString(2).padStart(5, "0")).join("");
  const secret = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + step));
  const digest = createHmac("sha1", secret).update(counter).digest();
  const at = digest[19]! & 15;
  return String((digest.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

describe("an account", () => {
  it("is created once, with a password that is not the one of the vault", async () => {
    const { page } = await withVault();
    const email = newEmail();
    await createAccount(page, email, "too short");
    await refused(page, "Use at least 12 characters.");
    await createAccount(page, email, ACCOUNT_PASSWORD, "something else");
    await refused(page, "The two passwords are not the same.");
    await createAccount(page, email, PASSWORD);
    await refused(page, /That is the password of this vault/);
    await createAccount(page, email);
    await signedIn(page, email);
    await button(page, "Sign out").click();
    await createAccount(page, email, "another long password");
    await refused(page, "There is an account for this address already. Sign in instead.");
    await button(page, "I have an account").click();

    const requests: string[] = [];
    page.on("request", (request) => request.url().includes("/v1/auth/") && requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
    await signIn(page, email, "not the password");
    await refused(page, "The email address or the password is not right.");
    assert.deepEqual(requests, ["POST /v1/auth/login"], "one mistake is one request");
    await signIn(page, email);
    await signedIn(page, email);
  });

  it("is not offered where the server takes no new ones", async () => {
    const closed = await startServer({ OBSCURA_REGISTRATION: "closed" });
    const { page } = await withVault({}, closed);
    await goTo(page, "Account");
    await page.getByLabel("Email address").waitFor();
    assert.equal(await button(page, "Create an account").count(), 0);
  });

  it("stays signed in when the short-lived token runs out, with one renewal for all requests", async () => {
    const page = await openConsole(await newProfile(base));
    // With a trial vault the page asks for everything at the same time.
    const trial = async () => {
      await button(page, /^Try it out/).click();
      await createVault(page);
    };
    await trial();
    const email = newEmail();
    await createAccount(page, email);
    await signedIn(page, email);
    await page.evaluate(() => {
      const session = JSON.parse(sessionStorage.getItem("obscura.session")!);
      sessionStorage.setItem("obscura.session", JSON.stringify({ ...session, accessToken: "expired" }));
    });
    await page.reload();
    await trial();
    const renewals: number[] = [];
    page.on("response", (response) => response.url().endsWith("/v1/auth/refresh") && renewals.push(response.status()));
    await goTo(page, "Account");
    await signedIn(page, email);
    assert.deepEqual(renewals, [200]);
    complaints.length = 0; // the browser notes every 401, and these were meant to happen
  });
});

describe("the copy of the keys", () => {
  it("brings the vault back with the password of today, not the one from when it was made", async () => {
    const { page } = await withVault();
    await upload(page, noteFile);
    const email = newEmail();
    await createAccount(page, email);
    await page.getByText("The account has no copy of the keys of this vault yet.").waitFor();
    await button(page, "Keep a copy").click();
    await page.getByText(/^The account has a copy of the locked keys of this vault/).waitFor();
    const updated = page.waitForResponse((response) => response.url().endsWith("/keywraps") && response.request().method() === "PUT");
    await changeVaultPassword(page, PASSWORD, "the password of today");
    assert.equal((await updated).status(), 200);
    await lock(page);
    await loseVaultFile(page);
    await page.reload();
    await refused(page, /the vault file with their keys is missing/);
    await button(page, "Restore from my account").click();
    await page.getByLabel(/^This vault, copy from/).waitFor();
    await button(page, "Restore").click();
    await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await button(page, "Unlock").click();
    await refused(page, "That is not the password of this vault.");
    await unlock(page, "the password of today");
    await expectNames(page, ["note.txt"]);
  });

  it("is brought up to date at the next sign-in when the keys changed without it", async () => {
    const { page } = await withVault();
    const email = newEmail();
    await createAccount(page, email);
    await button(page, "Keep a copy").click();
    await page.getByText(/^The account has a copy/).waitFor();
    await button(page, "Sign out").click();
    await goTo(page, "Security");
    await button(page, "Make a new phrase").click();
    await page.getByRole("dialog").getByRole("button", { name: "Make a new phrase" }).click();
    const phrase = await passPhrase(page);
    await page.getByText(/^Your account still has the keys from before/).waitFor();
    await goTo(page, "Account");
    await signIn(page, email);
    await signedIn(page, email);

    await lock(page);
    await loseVaultFile(page);
    await page.reload();
    await button(page, "Restore from my account").click();
    await page.getByLabel(/^This vault, copy from/).waitFor();
    await button(page, "Restore").click();
    await button(page, "Use the recovery phrase").click();
    await page.getByLabel("Recovery phrase", { exact: true }).fill(phrase);
    await button(page, "Unlock").click();
    await button(page, "Lock").waitFor();
  });

  it("does not stand in the way of the account when the vault file cannot be read", async () => {
    const { page } = await withVault();
    const email = newEmail();
    await createAccount(page, email);
    await button(page, "Keep a copy").click();
    await page.getByText(/^The account has a copy/).waitFor();
    await goTo(page, "Files");
    await loseVaultFile(page);
    await goTo(page, "Account");
    await page.getByText(/^The copy in your account may still have the keys from before/).waitFor();
    await signedIn(page, email);
    await page.getByText(/^The account has a copy/).waitFor();
  });

  it("can be used by somebody who signs in on the locked page, and is offered with a warning over a good vault", async () => {
    const { page } = await withVault();
    const email = newEmail();
    await createAccount(page, email);
    await button(page, "Keep a copy").click();
    await page.getByText(/^The account has a copy/).waitFor();
    await button(page, "Sign out").click();
    await lock(page);
    await button(page, "Restore from my account").click();
    const requests: string[] = [];
    page.on("request", (request) => request.url().includes("/v1/auth/") && requests.push(request.url()));
    await signIn(page, email, PASSWORD); // the page asks for two passwords, and this is the other one
    await refused(page, /That is the password of this vault, so it was not sent to the server/);
    assert.deepEqual(requests, []);
    await signIn(page, email);
    await page.getByText(/^This vault has its vault file\. Replacing it brings back/).waitFor();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await unlock(page);

    await goTo(page, "Account");
    await button(page, "Remove the copy").click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove the copy" }).click();
    await page.getByText("The account has no copy of the keys of this vault yet.").waitFor();
    await lock(page);
    await button(page, "Restore from my account").click();
    await page.getByText("The account has no copy of the keys of this vault.").waitFor();
  });
});

describe("two-factor", () => {
  it("is turned on with a code, asked for from then on, and turned off with a code", async () => {
    const { page } = await withVault();
    const email = newEmail();
    await createAccount(page, email);
    await signedIn(page, email);
    await button(page, "Turn on").click();
    const secret = await page.getByRole("dialog").locator(".code").innerText();
    await page.getByLabel("Code that the app shows").fill("000000");
    await page.getByRole("dialog").getByRole("button", { name: "Turn on" }).click();
    await refused(page, /^That code is not right/);
    await page.getByLabel("Code that the app shows").fill(totp(secret));
    await page.getByRole("dialog").getByRole("button", { name: "Turn on" }).click();
    await page.getByText("Your backup codes. They are shown this one time.").waitFor();
    const codes = await page.locator(".codes li").allInnerTexts();
    assert.equal(codes.length, 10);
    await button(page, "I have them").click();

    await button(page, "Sign out").click();
    await signIn(page, email);
    const field = page.getByLabel("Code from your authenticator app, or a backup code");
    await field.fill("123456");
    const requests: string[] = [];
    page.on("request", (request) => request.url().includes("/v1/auth/") && requests.push(new URL(request.url()).pathname));
    await button(page, "Continue").click();
    await refused(page, /^That code is not right/);
    assert.deepEqual(requests, ["/v1/auth/totp/verify"], "one wrong code is one request");
    await field.fill(codes[0]!.toLowerCase().replaceAll("-", ""));
    await button(page, "Continue").click();
    await page.getByText(/^On\..*9 backup codes are left/).waitFor();

    await button(page, "New backup codes").click();
    await page.getByLabel("Code from the app, or a backup code").fill(totp(secret, 1));
    await button(page, "Make new codes").click();
    await page.locator(".codes li").nth(9).waitFor();
    const fresh = await page.locator(".codes li").allInnerTexts();
    assert.equal(fresh.length, 10);
    assert.ok(!fresh.includes(codes[1]!));
    await button(page, "Turn off").click();
    await page.getByLabel("Code from the app, or a backup code").fill(codes[1]!);
    await page.getByRole("dialog").getByRole("button", { name: "Turn off" }).click();
    await refused(page, /^That code is not right/);
    await page.getByLabel("Code from the app, or a backup code").fill(fresh[0]!);
    await page.getByRole("dialog").getByRole("button", { name: "Turn off" }).click();
    await page.getByText(/^Off\. With it/).waitFor();
    complaints.length = 0; // refused codes, which the browser notes
  });
});

describe("other sign-ins", () => {
  it("are listed, can be ended, and hear about it", async () => {
    const [first, second] = [await withVault(), await withVault()];
    const email = newEmail();
    await createAccount(first.page, email);
    await signedIn(first.page, email);
    await goTo(second.page, "Account");
    await signIn(second.page, email, "a wrong password");
    await refused(second.page, "The email address or the password is not right.");
    await signIn(second.page, email);
    await signedIn(second.page, email);

    await goTo(first.page, "Files");
    await goTo(first.page, "Account");
    await row(first.page, "Chrome on Windows, this one").or(row(first.page, "Chrome on Linux, this one")).or(row(first.page, "Chrome on macOS, this one")).waitFor();
    await first.page.getByText("Signed in failed").waitFor();
    await button(first.page, "Sign out everywhere else").click();
    await first.page.getByText("Signed out everywhere else.").waitFor();
    assert.equal(await button(first.page, "Sign out everywhere else").count(), 0);

    await goTo(second.page, "Files");
    await goTo(second.page, "Account");
    await second.page.getByText("You have been signed out. Sign in again.").waitFor();
    await goTo(second.page, "Files"); // the vault does not care
    await second.page.getByText("This folder is empty").waitFor();
    complaints.length = 0;
  });
});

describe("leaving", () => {
  it("takes the data along, and the vault stays", async () => {
    const { page } = await withVault();
    await upload(page, noteFile);
    const email = newEmail();
    await createAccount(page, email);
    await button(page, "Keep a copy").click();
    await page.getByText(/^The account has a copy/).waitFor();
    const [file] = await Promise.all([page.waitForEvent("download"), button(page, "Download").click()]);
    const data = JSON.parse(readFileSync(await file.path(), "utf8"));
    assert.equal(data.account.email, email);
    assert.equal(data.keyWraps.length, 2);
    assert.ok(!JSON.stringify(data).includes("note.txt"));
    await button(page, "Delete the account").click();
    await page.getByLabel(`Type ${email} to delete it`).fill(email);
    await page.getByRole("dialog").getByRole("button", { name: "Delete the account" }).click();
    await page.getByText("The account is deleted. Your vault is not affected.").waitFor();
    await signIn(page, email);
    await refused(page, "The email address or the password is not right.");
    await goTo(page, "Files");
    await expectNames(page, ["note.txt"]);
    complaints.length = 0;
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
      await goTo(page, "Account");
      await look("signed out");
      const email = newEmail();
      await createAccount(page, email);
      await signedIn(page, email);
      await button(page, "Keep a copy").click();
      await page.getByText(/^The account has a copy/).waitFor();
      await look("signed in");
      await button(page, "Turn on").click();
      const secret = await page.getByRole("dialog").locator(".code").innerText();
      await look("two-factor");
      await page.getByLabel("Code that the app shows").fill(totp(secret));
      await page.getByRole("dialog").getByRole("button", { name: "Turn on" }).click();
      await page.getByText("Your backup codes. They are shown this one time.").waitFor();
      await look("backup codes");
      await lock(page);
      await button(page, "Restore from my account").click();
      await page.getByLabel(/^This vault, copy from/).waitFor();
      await look("restore");
      assert.deepEqual(problems, []);
    });
  }
});

it("made the browser complain about nothing", () => assert.deepEqual(complaints.filter((complaint) => !/status of (400|401|409)/.test(complaint)), []));
