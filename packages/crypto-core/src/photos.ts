/**
 * Google Photos **Picker API** client.
 *
 * This is the only remaining way an app can read a user's existing Google Photos. The broad library
 * scopes were removed on 31 March 2025 (docs/RESEARCH.md §2), so an app can no longer enumerate a
 * library at all — the user picks, in Google's own UI, and the app receives exactly what they
 * chose. Scope: `https://www.googleapis.com/auth/photospicker.mediaitems.readonly`, which is not a
 * restricted scope and needs no CASA assessment.
 *
 * Two limits that decide when to use this instead of Takeout, and both are the API's, not ours:
 *
 *  1. **Location metadata is not available.** Google's own documentation states a `=d` download
 *     retains "all the Exif metadata except the location metadata", and GPS is withheld from the
 *     API deliberately. Importing 20 years of photos this way silently discards every coordinate.
 *     Takeout sidecars *do* carry `geoData`, which is why the Takeout path exists and why the UI
 *     must not present these two as interchangeable.
 *  2. **`baseUrl` expires after 60 minutes**, sooner if the user revokes access. A long import has
 *     to re-list rather than hold URLs, so `downloadItem` takes the item and not a cached URL.
 *
 * Photos remains read-only in every direction: there is no content-replace and no delete endpoint,
 * so the app can never clean up after itself. Import is additive, and removing Google's plaintext
 * copy is always the user's own separate action.
 */

import { ObscuraError } from "./errors.ts";

const PICKER_BASE = "https://photospicker.googleapis.com/v1";

export const PHOTOS_PICKER_SCOPE =
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly";

export interface PickingSession {
  id: string;
  /** Send the user here — it is Google's picker UI, not ours. */
  pickerUri: string;
  /** True once the user has finished picking. */
  mediaItemsSet: boolean;
  expireTime?: string;
  pollingConfig?: { pollInterval?: string; timeoutIn?: string };
}

export interface PickedMediaItem {
  id: string;
  createTime?: string;
  type?: "PHOTO" | "VIDEO" | "TYPE_UNSPECIFIED";
  mediaFile?: {
    baseUrl?: string;
    mimeType?: string;
    filename?: string;
    mediaFileMetadata?: {
      width?: number;
      height?: number;
      cameraMake?: string;
      cameraModel?: string;
      videoMetadata?: { fps?: number; processingStatus?: string };
    };
  };
}

export interface PickerClientOptions {
  getAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
}

export class PhotosPickerError extends ObscuraError {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class PhotosPickerClient {
  private readonly getAccessToken: () => Promise<string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: PickerClientOptions) {
    this.getAccessToken = options.getAccessToken;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.getAccessToken();
    const response = await this.fetchImpl(`${PICKER_BASE}${path}`, {
      ...init,
      headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      throw new PhotosPickerError(
        response.status,
        `Google Photos picker request failed (${response.status}): ${await response.text()}`,
      );
    }
    return response;
  }

  async createSession(): Promise<PickingSession> {
    const response = await this.request("/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    return (await response.json()) as PickingSession;
  }

  async getSession(sessionId: string): Promise<PickingSession> {
    return (await (await this.request(`/sessions/${encodeURIComponent(sessionId)}`)).json()) as PickingSession;
  }

  /** Sessions are a server-side resource; leaving them around is untidy and keeps a grant alive. */
  async deleteSession(sessionId: string): Promise<void> {
    await this.request(`/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  }

  /**
   * Poll until the user finishes picking.
   *
   * Honours the server's `pollingConfig.pollInterval` rather than picking an interval — Google
   * throttles callers that ignore it, and an import that gets rate-limited at the very first step
   * looks to the user like the app is broken.
   */
  async waitForSelection(
    sessionId: string,
    options: { signal?: AbortSignal; timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {},
  ): Promise<PickingSession> {
    const deadline = Date.now() + (options.timeoutMs ?? 15 * 60_000);
    const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

    for (;;) {
      if (options.signal?.aborted) throw new ObscuraError("picker cancelled");
      const session = await this.getSession(sessionId);
      if (session.mediaItemsSet) return session;
      if (Date.now() > deadline) {
        throw new ObscuraError("timed out waiting for photos to be selected");
      }
      await sleep(parsePollInterval(session.pollingConfig?.pollInterval));
    }
  }

  /** All picked items, following pagination. The user chose these, so the count is self-limiting. */
  async listMediaItems(sessionId: string): Promise<PickedMediaItem[]> {
    const items: PickedMediaItem[] = [];
    let pageToken: string | undefined;
    do {
      const query = new URLSearchParams({ sessionId, pageSize: "100" });
      if (pageToken) query.set("pageToken", pageToken);
      const page = (await (await this.request(`/mediaItems?${query.toString()}`)).json()) as {
        mediaItems?: PickedMediaItem[];
        nextPageToken?: string;
      };
      items.push(...(page.mediaItems ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return items;
  }

  /**
   * Download the original bytes.
   *
   * `=d` for images and `=dv` for video are Google's documented download parameters; omitting them
   * yields a resized display copy, which would quietly downgrade every photo the user "backed up".
   */
  async downloadItem(item: PickedMediaItem): Promise<Uint8Array> {
    const baseUrl = item.mediaFile?.baseUrl;
    if (!baseUrl) throw new ObscuraError(`picked item ${item.id} has no download URL`);

    const suffix = item.type === "VIDEO" ? "=dv" : "=d";
    const token = await this.getAccessToken();
    const response = await this.fetchImpl(`${baseUrl}${suffix}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      // 403 here almost always means the 60-minute baseUrl lifetime elapsed mid-import.
      throw new PhotosPickerError(
        response.status,
        response.status === 403
          ? "download link expired — re-open the picker and select the remaining items"
          : `download failed (${response.status})`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }
}

function parsePollInterval(value: string | undefined): number {
  // Protobuf Duration, e.g. "3s" or "1.500s". Clamped so a bad value cannot busy-loop or stall.
  const seconds = value ? Number.parseFloat(value.replace(/s$/, "")) : Number.NaN;
  return Math.min(30_000, Math.max(1_000, Number.isFinite(seconds) ? seconds * 1000 : 3_000));
}

/** Vault path for a picked item: `Photos/YYYY/MM/filename`, mirroring the Takeout layout. */
export function pickedItemPath(item: PickedMediaItem, root = "Photos"): string {
  const filename = item.mediaFile?.filename ?? `${item.id}.bin`;
  const created = item.createTime ? new Date(item.createTime) : null;
  if (!created || Number.isNaN(created.getTime())) return `${root}/undated/${filename}`;
  const year = created.getUTCFullYear().toString().padStart(4, "0");
  const month = (created.getUTCMonth() + 1).toString().padStart(2, "0");
  return `${root}/${year}/${month}/${filename}`;
}
