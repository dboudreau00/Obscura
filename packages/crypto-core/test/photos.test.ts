import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PhotosPickerClient,
  PhotosPickerError,
  pickedItemPath,
  type PickedMediaItem,
} from "../src/index.ts";

/**
 * A stand-in for `photospicker.googleapis.com`.
 *
 * Modelled on the documented Picker API so the client's URL construction, pagination, download
 * parameters, and auth header are all actually exercised. A mock that returns whatever the client
 * asks for would test nothing — the interesting bugs are in what goes over the wire.
 */
class FakePicker {
  readonly requests: { method: string; url: string; auth: string | null }[] = [];
  sessions = new Map<string, { mediaItemsSet: boolean; polls: number }>();
  items: PickedMediaItem[] = [];
  /** Number of polls before the user "finishes" picking. */
  pollsBeforeReady = 2;
  /** Force the next download to fail with this status. */
  downloadStatus = 200;

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    this.requests.push({ method, url, auth: headers.Authorization ?? null });

    if (!headers.Authorization?.startsWith("Bearer ")) {
      return new Response("missing token", { status: 401 });
    }

    if (url.endsWith("/v1/sessions") && method === "POST") {
      this.sessions.set("sess_1", { mediaItemsSet: false, polls: 0 });
      return Response.json({
        id: "sess_1",
        pickerUri: "https://photos.google.com/picker/sess_1",
        mediaItemsSet: false,
        pollingConfig: { pollInterval: "1s", timeoutIn: "1800s" },
      });
    }

    const sessionMatch = /\/v1\/sessions\/([^?]+)$/.exec(url);
    if (sessionMatch && method === "GET") {
      const session = this.sessions.get(sessionMatch[1]!);
      if (!session) return new Response("no such session", { status: 404 });
      session.polls++;
      session.mediaItemsSet = session.polls >= this.pollsBeforeReady;
      return Response.json({
        id: sessionMatch[1],
        mediaItemsSet: session.mediaItemsSet,
        pollingConfig: { pollInterval: "1s" },
      });
    }
    if (sessionMatch && method === "DELETE") {
      this.sessions.delete(sessionMatch[1]!);
      return new Response(null, { status: 200 });
    }

    if (url.includes("/v1/mediaItems?")) {
      const query = new URL(url).searchParams;
      assert.equal(query.get("sessionId"), "sess_1");
      const page = Number(query.get("pageToken") ?? "0");
      const pageSize = 2; // deliberately smaller than the client's request, to force pagination
      const slice = this.items.slice(page * pageSize, (page + 1) * pageSize);
      const hasMore = (page + 1) * pageSize < this.items.length;
      return Response.json({
        mediaItems: slice,
        ...(hasMore ? { nextPageToken: String(page + 1) } : {}),
      });
    }

    if (url.startsWith("https://cdn.example/")) {
      if (this.downloadStatus !== 200) return new Response("no", { status: this.downloadStatus });
      return new Response(new TextEncoder().encode(`bytes-for:${url}`));
    }

    return new Response("not found", { status: 404 });
  };
}

function clientFor(fake: FakePicker): PhotosPickerClient {
  return new PhotosPickerClient({
    getAccessToken: async () => "token-123",
    fetchImpl: fake.fetch as unknown as typeof fetch,
  });
}

const noSleep = async () => {};

describe("PhotosPickerClient", () => {
  it("creates a session and returns the URI the user must visit", async () => {
    const fake = new FakePicker();
    const session = await clientFor(fake).createSession();
    assert.equal(session.pickerUri, "https://photos.google.com/picker/sess_1");
    assert.equal(fake.requests[0]?.method, "POST");
    assert.equal(fake.requests[0]?.auth, "Bearer token-123");
  });

  it("polls until the user has finished picking", async () => {
    const fake = new FakePicker();
    fake.pollsBeforeReady = 3;
    const client = clientFor(fake);
    const created = await client.createSession();

    const session = await client.waitForSelection(created.id, { sleep: noSleep });
    assert.equal(session.mediaItemsSet, true);
    assert.equal(fake.sessions.get("sess_1")?.polls, 3);
  });

  it("gives up rather than polling forever", async () => {
    const fake = new FakePicker();
    fake.pollsBeforeReady = Number.POSITIVE_INFINITY;
    const client = clientFor(fake);
    await client.createSession();
    await assert.rejects(
      () => client.waitForSelection("sess_1", { sleep: noSleep, timeoutMs: -1 }),
      /timed out/,
    );
  });

  it("honours an abort", async () => {
    const fake = new FakePicker();
    const client = clientFor(fake);
    await client.createSession();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => client.waitForSelection("sess_1", { sleep: noSleep, signal: controller.signal }),
      /cancelled/,
    );
  });

  it("follows pagination to the end", async () => {
    const fake = new FakePicker();
    fake.items = Array.from({ length: 5 }, (_, i) => ({
      id: `item_${i}`,
      mediaFile: { baseUrl: `https://cdn.example/${i}`, filename: `IMG_${i}.jpg` },
    }));

    const items = await clientFor(fake).listMediaItems("sess_1");
    assert.equal(items.length, 5);
    assert.deepEqual(items.map((item) => item.id), ["item_0", "item_1", "item_2", "item_3", "item_4"]);
  });

  it("downloads originals, not display copies", async () => {
    const fake = new FakePicker();
    const client = clientFor(fake);

    const photo = await client.downloadItem({ id: "p", type: "PHOTO", mediaFile: { baseUrl: "https://cdn.example/p" } });
    const video = await client.downloadItem({ id: "v", type: "VIDEO", mediaFile: { baseUrl: "https://cdn.example/v" } });

    // Omitting =d / =dv silently yields a resized copy — every "backed up" photo downgraded.
    assert.equal(new TextDecoder().decode(photo), "bytes-for:https://cdn.example/p=d");
    assert.equal(new TextDecoder().decode(video), "bytes-for:https://cdn.example/v=dv");
  });

  it("explains an expired download link instead of reporting a bare 403", async () => {
    const fake = new FakePicker();
    fake.downloadStatus = 403;
    await assert.rejects(
      () => clientFor(fake).downloadItem({ id: "p", mediaFile: { baseUrl: "https://cdn.example/p" } }),
      (error: Error) => {
        assert.ok(error instanceof PhotosPickerError);
        // baseUrl lives 60 minutes; a long import hits this and it is not the user's fault.
        assert.match(error.message, /expired/);
        return true;
      },
    );
  });

  it("refuses an item with no download URL", async () => {
    await assert.rejects(
      () => clientFor(new FakePicker()).downloadItem({ id: "p", mediaFile: {} }),
      /no download URL/,
    );
  });

  it("deletes the session when the import is done", async () => {
    const fake = new FakePicker();
    await clientFor(fake).createSession();
    await clientFor(fake).deleteSession("sess_1");
    assert.equal(fake.sessions.has("sess_1"), false);
  });

  it("sends the bearer token on every request, including downloads", async () => {
    const fake = new FakePicker();
    const client = clientFor(fake);
    await client.createSession();
    await client.downloadItem({ id: "p", mediaFile: { baseUrl: "https://cdn.example/p" } });
    assert.ok(fake.requests.length >= 2);
    for (const request of fake.requests) assert.equal(request.auth, "Bearer token-123");
  });
});

describe("pickedItemPath", () => {
  it("files by creation date, mirroring the Takeout layout", () => {
    assert.equal(
      pickedItemPath({ id: "x", createTime: "2019-01-01T12:00:00Z", mediaFile: { filename: "IMG_1.jpg" } }),
      "Photos/2019/01/IMG_1.jpg",
    );
  });

  it("falls back to undated for a missing or unparseable timestamp", () => {
    assert.equal(pickedItemPath({ id: "x", mediaFile: { filename: "a.jpg" } }), "Photos/undated/a.jpg");
    assert.equal(
      pickedItemPath({ id: "x", createTime: "not-a-date", mediaFile: { filename: "a.jpg" } }),
      "Photos/undated/a.jpg",
    );
  });

  it("falls back to the item id when Google sends no filename", () => {
    assert.equal(pickedItemPath({ id: "abc" }), "Photos/undated/abc.bin");
  });
});
