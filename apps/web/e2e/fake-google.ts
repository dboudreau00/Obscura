/**
 * Google for the browser tests: Drive as the core's own tests have it, and a page with a few links for the sign-in.
 *
 * It answers behind the browser's network layer, so the content policy of the page decides what gets that far, and
 * the browser holds it to the rules for other origins. None of this has talked to real Google.
 */

import type { BrowserContext, Page, Route } from "playwright-core";

import { FakeDrive } from "../../../packages/crypto-core/test/fake-drive.ts";
import { button } from "./harness.ts";

/** Google with any number of accounts. The first one is signed in. */
export class FakeGoogle {
  readonly drives = [new FakeDrive()];
  /** Whose turn it is on Google's page. */
  account = 0;
  readonly asked: URL[] = [];
  /** Called for every request to Drive, before it is answered. */
  onRequest: (url: URL) => void = () => {};
  private issued = 0;

  get drive(): FakeDrive {
    return this.drives[this.account]!;
  }

  /** The hour is over. */
  expire(): void {
    for (const drive of this.drives) drive.tokens = new Set();
  }

  async install(context: BrowserContext): Promise<void> {
    this.expire();
    await context.route("https://accounts.google.com/**", async (route) => {
      const url = new URL(route.request().url());
      this.asked.push(url);
      const value = `token-${this.account}-${++this.issued}`;
      this.drive.tokens?.add(value);
      const back = (fields: Record<string, string>) =>
        `${url.searchParams.get("redirect_uri")}#${new URLSearchParams({ state: url.searchParams.get("state") ?? "", ...fields })}`;
      const scope = url.searchParams.get("scope") ?? "";
      const link = (label: string, fields: Record<string, string>) => `<p><a href="${back(fields).replaceAll("&", "&amp;")}">${label}</a></p>`;
      await route.fulfill({
        contentType: "text/html",
        // Cuts the tie to the page that opened the window, as a careful sign-in page does. What comes back has to
        // find its way without it.
        headers: { "cross-origin-opener-policy": "same-origin" },
        body: `<!doctype html><title>Google</title>${link("Allow", { access_token: value, token_type: "Bearer", expires_in: "3599", scope })}${link("Deny", { error: "access_denied" })}${link("Allow without the box", { access_token: value, token_type: "Bearer", expires_in: "3599", scope: "email" })}`,
      });
    });
    await context.route("https://www.googleapis.com/**", (route) => this.answer(route));
  }

  private async answer(route: Route): Promise<void> {
    const request = route.request();
    // What Google sends along for pages of other origins. A browser shows the page only the headers named here.
    const headers = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "authorization, content-type, range, content-range, x-upload-content-type, x-upload-content-length",
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE",
      "access-control-expose-headers": "location, range",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    this.onRequest(new URL(request.url()));
    const sent = await request.allHeaders();
    const body = request.postDataBuffer();
    const owner = this.drives.find((drive) => drive.tokens?.has((sent.authorization ?? "").replace("Bearer ", ""))) ?? this.drive;
    const answer = await owner.fetch(request.url(), {
      method: request.method(),
      headers: sent,
      body: body ? (/json/.test(sent["content-type"] ?? "") ? body.toString("utf8") : new Uint8Array(body)) : undefined,
    });
    await route.fulfill({
      status: answer.status,
      headers: { ...Object.fromEntries(answer.headers), ...headers },
      body: Buffer.from(await answer.arrayBuffer()),
    });
  }
}

/** Press the button that opens Google's window, and one of the links in it. */
export async function google(page: Page, name = "Continue with Google", choose = "Allow"): Promise<void> {
  const [popup] = await Promise.all([page.waitForEvent("popup"), button(page, name).click()]);
  await popup.getByRole("link", { name: choose, exact: true }).click();
  if (!popup.isClosed()) await popup.waitForEvent("close");
}
