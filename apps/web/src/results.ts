/**
 * What the last upload, import, check and export came to.
 *
 * Kept with the open vault instead of with the page that started the work. Such work takes its time, somebody goes
 * to another page meanwhile, and the list of files that could not be stored must not be gone with the first page.
 */

import { useCallback, useRef, useState } from "react";

import type { ExportSummary, FsckReport, ImportSummary } from "@obscura/crypto-core";

import type { Notify, ToastTone } from "./Toasts.tsx";
import type { Failure, UploadSummary } from "./protocol.ts";

export type Page = "files" | "photos" | "documents" | "trash" | "import" | "security" | "check" | "account";

export interface Results {
  /** Only one that did not store everything. */
  upload: UploadSummary | null;
  /** Something that was done with several files and did not work out for all of them, on the page where it was begun. */
  work: { page: Page; text: string; failures: Failure[]; stopped: string | null } | null;
  imports: Array<{ archive: string; summary: ImportSummary | null; error: string | null }>;
  check: FsckReport | null;
  export: ExportSummary | null;
}

export interface ResultBoard {
  results: Results;
  /** Keep something for its page. `message` is for somebody who is looking at another one. */
  keep: (page: Page, news: (all: Results) => Partial<Results>, message?: string, tone?: ToastTone) => void;
  /** Something went wrong with the work of a page. It shows that itself, unless somebody has left it meanwhile. */
  failed: (page: Page, message: string) => void;
}

export function useResults(showing: Page, show: (page: Page) => void, notify: Notify): ResultBoard {
  const [results, setResults] = useState<Results>({ upload: null, work: null, imports: [], check: null, export: null });
  const now = useRef(showing);
  now.current = showing;
  const keep = useCallback<ResultBoard["keep"]>(
    (page, news, message, tone) => {
      setResults((all) => ({ ...all, ...news(all) }));
      if (message && now.current !== page) notify(message, tone, { label: "Show", run: () => show(page) });
    },
    [show, notify],
  );
  const failed = useCallback<ResultBoard["failed"]>((page, message) => void (now.current !== page && notify(message, "bad")), [notify]);
  return { results, keep, failed };
}
