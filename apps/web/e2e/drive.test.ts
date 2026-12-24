/** A vault in Google Drive, from the sign-in to the hour that is over in the middle of an upload. Google is a fake. */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { before, describe, it } from "node:test";

import type { BrowserContext, Page } from "playwright-core";

import { FakeDrive } from "../../../packages/crypto-core/test/fake-drive.ts";
import { FakeGoogle, google } from "./fake-google.ts";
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
  startServer,
  tempDir,
  unlock,
  upload,
} from "./harness.ts";

const CLIENT_ID = "123456-abc.apps.googleusercontent.com";
let base = "";
const dir = tempDir();
const noteFile = fileIn(dir, "note.txt", "hello");

before(async () => {
  base = await startServer({ OBSCURA_GOOGLE_CLIENT_ID: CLIENT_ID });
});

async function withDriveVault(): Promise<{ context: BrowserContext; page: Page; fake: FakeGoogle }> {
  const context = await newProfile(base);
  const fake = new FakeGoogle();
  await fake.install(context);
  const page = await openConsole(context);
  await button(page, /^Google Drive/).click();
  await google(page);
  await createVault(page);
  return { context, page, fake };
}

describe("signing in to Google", () => {
  it("is not offered where the server has no client id", async () => {
    const page = await openConsole(await newProfile(await startServer()));
    await button(page, /^Try it out/).waitFor();
    assert.equal(await button(page, /^Google Drive/).count(), 0);
  });

  it("asks for the files of this app and nothing else, and keeps the token to itself", async () => {
    const context = await newProfile(base);
    const fake = new FakeGoogle();
    await fake.install(context);
    const toServer: string[] = [];
    context.on("request", (request) => request.url().startsWith(base) && toServer.push(`${request.url()} ${request.postData() ?? ""}`));
    const page = await openConsole(context);
    await button(page, /^Google Drive/).click();
    await google(page);
    await page.getByLabel("Password for the new vault").waitFor();
    const { searchParams } = fake.asked[0]!;
    assert.deepEqual(
      [searchParams.get("client_id"), searchParams.get("redirect_uri"), searchParams.get("response_type"), searchParams.get("scope")],
      [CLIENT_ID, `${base}/oauth.html`, "token", "https://www.googleapis.com/auth/drive.file"],
    );
    assert.match(searchParams.get("state") ?? "", /^[0-9a-f-]{36}$/);
    assert.ok(toServer.some((line) => line.includes("/oauth.html")));
    assert.ok(!toServer.some((line) => line.includes("token-0-")), "the server must not hear of the token");
    const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
    assert.ok(!stored.includes("token-0-"));
  });

  it("can be refused, given up and tried again", async () => {
    const context = await newProfile(base);
    await new FakeGoogle().install(context);
    const page = await openConsole(context);
    await button(page, /^Google Drive/).click();
    await google(page, undefined, "Deny");
    await page.getByRole("alert").getByText("Google was not allowed to let Obscura in. Nothing was changed.").waitFor();
    await google(page, undefined, "Allow without the box");
    await page.getByRole("alert").getByText(/Sign in again and leave the box for that ticked/).waitFor();
    const [popup] = await Promise.all([page.waitForEvent("popup"), button(page, "Continue with Google").click()]);
    await popup.close(); // which this page cannot see
    await page.getByText("Waiting for Google…").waitFor();
    await button(page, "Cancel").click();
    await page.getByRole("dialog").waitFor({ state: "detached" });
    assert.equal(await page.locator(".vaults > li").count(), 0);
    assert.equal(await page.getByRole("alert").count(), 0, "giving up is not an error");
  });

  it("takes no token that it did not ask for", async () => {
    const context = await newProfile(base);
    const fake = new FakeGoogle();
    await fake.install(context);
    const page = await openConsole(context);
    await button(page, /^Google Drive/).click();
    const [popup] = await Promise.all([page.waitForEvent("popup"), button(page, "Continue with Google").click()]);
    const stranger = await context.newPage();
    await stranger.goto("/oauth.html#access_token=somebody-elses&state=guessed&expires_in=3600&scope=https://www.googleapis.com/auth/drive.file");
    await page.waitForTimeout(300);
    assert.ok(!stranger.url().includes("somebody-elses"), "a token does not stay in the address");
    await page.getByText("Waiting for Google…").waitFor();
    await popup.getByRole("link", { name: "Allow", exact: true }).click();
    await page.getByLabel("Password for the new vault").waitFor();
  });
});

describe("two windows of Google", () => {
  it("lead to the same place, whichever is used in the end", async () => {
    const context = await newProfile(base);
    await new FakeGoogle().install(context);
    const page = await openConsole(context);
    await button(page, /^Google Drive/).click();
    const [first] = await Promise.all([page.waitForEvent("popup"), button(page, "Continue with Google").click()]);
    const [second] = await Promise.all([page.waitForEvent("popup"), button(page, "Open the window again").click()]);
    await first.getByRole("link", { name: "Allow", exact: true }).click();
    await page.getByLabel("Password for the new vault").waitFor();
    assert.equal(await page.locator(".vaults > li").count(), 1);
    await second.close();
  });
});

describe("a vault in Google Drive", () => {
  it("is there on the next visit, small and large files alike", async () => {
    const { page, fake } = await withDriveVault();
    const large = fileIn(dir, "large.bin", randomBytes(9_000_000));
    assert.equal(await upload(page, [noteFile, large]), "Stored 2 files.");
    assert.equal(fake.drive.named("vault.obscura.json").length, 1);
    await page.reload();
    await page.getByText("Sign in to the Google account that this vault is in.").waitFor();
    await google(page);
    await unlock(page);
    await expectNames(page, ["large.bin", "note.txt"]);
    await page.getByText("Google Drive, folder “Obscura”").waitFor();
  });

  it("goes on where it stopped when the hour is over in the middle of an upload", async () => {
    const { page, fake } = await withDriveVault();
    let uploads = 0;
    fake.onRequest = (url) => {
      if (url.pathname.startsWith("/upload/drive/") && ++uploads === 4) fake.expire();
    };
    const files = Array.from({ length: 6 }, (_, i) => fileIn(dir, `hour/${i}.bin`, randomBytes(i % 2 ? 6_000_000 : 1000)));
    await page.getByLabel("Upload files").setInputFiles(files);
    await page.getByRole("dialog", { name: "Sign in to Google again" }).waitFor();
    // Closed by accident, which must not be the end of the upload.
    const [popup] = await Promise.all([page.waitForEvent("popup"), button(page, "Continue with Google").click()]);
    await popup.close();
    await google(page, "Open the window again");
    await page.getByText("Stored 6 files.").waitFor();
    await expectNames(page, files.map((_, i) => `${i}.bin`));
    const objects = [...fake.drive.files.values()].filter((file) => file.name.endsWith(".obs"));
    assert.equal(objects.length, 6, "nothing twice");
  });

  it("stops when nobody wants to sign in again, and says what was left out", async () => {
    const { page, fake } = await withDriveVault();
    await upload(page, noteFile);
    fake.expire();
    await page.getByLabel("Upload files").setInputFiles(["a.txt", "b.txt"].map((name) => ({ name, mimeType: "text/plain", buffer: Buffer.from(name) })));
    await page.getByRole("dialog", { name: "Sign in to Google again" }).waitFor();
    await button(page, "Not now").click();
    const report = page.getByRole("alert").filter({ hasText: "not stored" });
    await report.waitFor();
    assert.match(await report.innerText(), /0 files stored, 1 not stored, 1 left out\.[^]*a\.txt[^]*The sign-in with Google has expired/);
  });

  it("is not looked for in the wrong account", async () => {
    const { page, fake } = await withDriveVault();
    await upload(page, noteFile);
    fake.drives.push(new FakeDrive());
    fake.expire();
    fake.account = 1;
    await page.reload();
    await google(page);
    await page.getByRole("alert").getByText(/The folder of this vault is not in this Google account/).waitFor();
    assert.equal(await page.getByLabel("Password for the new vault").count(), 0);
    assert.equal(fake.drives[1]!.files.size, 0, "nothing is left behind in the other account");
    fake.account = 0;
    await google(page, "Use another Google account");
    assert.equal(fake.asked.at(-1)!.searchParams.get("prompt"), "select_account");
    await unlock(page);
    await expectNames(page, ["note.txt"]);
  });

  it("can be looked for in one account after the other, and none of them gets an empty folder", async () => {
    const context = await newProfile(base);
    const fake = new FakeGoogle();
    await fake.install(context);
    fake.drives.push(new FakeDrive());
    fake.account = 1;
    const page = await openConsole(context);
    await button(page, /^Google Drive/).click();
    await google(page);
    await page.getByLabel("Password for the new vault").waitFor();
    fake.account = 0;
    await google(page, "Use another Google account");
    await createVault(page);
    assert.equal(fake.drives[1]!.files.size, 0);
    assert.equal(fake.drives[0]!.named("Obscura").length, 1);
  });

  it("does not blame the settings when the Obscura server has not answered", async () => {
    const { context, page } = await withDriveVault();
    await context.route("**/v1/config", (route) => route.abort());
    await page.reload();
    await page.getByRole("alert").getByText(/^The Obscura server did not answer/).waitFor();
    await context.unroute("**/v1/config");
    await page.reload();
    await google(page);
    await unlock(page);
    complaints.length = 0; // the browser notes the request that failed
  });

  it("leaves no version behind that the old password opens", async () => {
    const { page, fake } = await withDriveVault();
    const [file] = fake.drive.named("vault.obscura.json");
    await goTo(page, "Security");
    const change = async (current: string, next: string) => {
      await page.getByLabel("Current password").fill(current);
      await page.getByLabel("New password", { exact: true }).fill(next);
      await page.getByLabel("New password again").fill(next);
      await button(page, "Change password").click();
    };
    await change(PASSWORD, "a second password");
    await page.getByText("Password changed.", { exact: true }).waitFor();
    assert.equal(file!.revisions.length, 1);

    // And says so when Drive does not let go of it.
    fake.drive.fault = ({ method, url }) => (method !== "GET" && url.pathname.includes("/revisions/") ? new Response("{}", { status: 403 }) : null);
    await change("a second password", "a third password");
    await page.getByText(/Google Drive still keeps an earlier version of the vault file/).waitFor();
    complaints.length = 0; // the browser notes the refusals above
  });

  it("from an earlier version of Obscura is on the list and opens", async () => {
    const { context, page, fake } = await withDriveVault();
    await upload(page, noteFile);
    await page.close();
    fake.expire();
    const again = await context.newPage();
    await again.goto("/favicon.svg");
    await again.evaluate(() => {
      const policy = { cameraRoll: true, wifiOnly: true, autoLockMinutes: 5, chunkSize: 1048576, argon2: { m: 65536, t: 3, p: 1 } };
      const entry = (id: string, name: string, backend: object) => ({ id, name, purpose: "photos", backend, vaultId: null, createdAt: "2026-09-01T10:00:00.000Z", policy: { ...policy, cameraRoll: id === "a" } });
      localStorage.setItem(
        "obscura.buckets.v1",
        JSON.stringify({ version: 1, buckets: [entry("a", "Camera roll", { kind: "drive", rootFolderName: "Obscura" }), entry("b", "Scratch", { kind: "memory" })] }),
      );
      localStorage.setItem("obscura.buckets.v1.active", "b");
    });
    await again.goto("/");
    assert.equal(await again.locator(".vaults > li").count(), 1, "what was only in memory is gone, and so is its entry");
    await google(again);
    await unlock(again);
    await expectNames(again, ["note.txt"]);
  });
});

describe("the look of things", () => {
  for (const [label, width, height] of [["wide", 1280, 860], ["phone", 390, 844]] as const) {
    it(`fits and passes the accessibility check: ${label}`, async () => {
      const context = await newProfile(base, { viewport: { width, height } });
      const fake = new FakeGoogle();
      await fake.install(context);
      const page = await openConsole(context);
      const problems: string[] = [];
      const look = async (view: string) => {
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        if (wide > 0) problems.push(`${view}: ${wide} px too wide`);
        for (const problem of await accessibilityProblems(page)) problems.push(`${view}: ${problem}`);
      };
      await button(page, /^Google Drive/).click();
      await look("add");
      await google(page);
      await createVault(page);
      fake.expire();
      await page.getByLabel("Upload files").setInputFiles(noteFile);
      await page.getByRole("dialog", { name: "Sign in to Google again" }).waitFor();
      await look("sign in again");
      await google(page);
      await page.getByText("Stored 1 file.").waitFor();
      await lock(page);
      await page.reload();
      await page.getByText("Sign in to the Google account that this vault is in.").waitFor();
      await look("sign in");
      assert.deepEqual(problems, []);
    });
  }
});

it("made the browser complain about nothing", () => assert.deepEqual(complaints.filter((complaint) => !/status of (308|401|404)/.test(complaint)), []));
