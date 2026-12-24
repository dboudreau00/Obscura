/** The files of an open vault: one folder at a time, or everything with a certain name. */

import { useCallback, useEffect, useMemo, useState } from "react";

import type { DirEntry } from "@obscura/crypto-core";

import { EntryList } from "./EntryList.tsx";
import { LatestPhotos, MOST } from "./LatestPhotos.tsx";
import { LockMark } from "./LockMark.tsx";
import { UploadReport, WorkReport } from "./Report.tsx";
import { SelectionBar, useSelection } from "./Selection.tsx";
import type { Notify } from "./Toasts.tsx";
import { isGoodbye, messageOf } from "./actions.ts";
import { useChanges } from "./changes.ts";
import { gatherDropped, gatherPicked, type Gathered } from "./dropped.ts";
import { NameDialog, useFileActions } from "./fileActions.tsx";
import { count } from "./format.ts";
import { useHiddenPhotos } from "./hiddenPhotos.ts";
import type { Jobs } from "./jobs.ts";
import { Problem, useHeading, useMore } from "./pages.tsx";
import { join, nameOf } from "./paths.ts";
import type { Found } from "./protocol.ts";
import type { ResultBoard } from "./results.ts";
import { useIndexed } from "./useIndexed.ts";
import type { OpenPlace } from "./vaultClient.ts";

/** Folders first, then the way the reader's language sorts, with 2 before 10. */
const collator = new Intl.Collator(undefined, { numeric: true });
const inOrder = (a: Found, b: Found): number =>
  a.kind === b.kind
    ? collator.compare(nameOf(a.path), nameOf(b.path)) || collator.compare(a.path, b.path)
    : a.kind === "directory"
      ? -1
      : 1;

const NONE: Found[] = [];

export interface FilesProps {
  place: OpenPlace;
  jobs: Jobs;
  board: ResultBoard;
  notify: Notify;
  onCheck: () => void;
  onPhotos: () => void;
}

export function Files({ place, jobs, board, notify, onCheck, onPhotos }: FilesProps) {
  const [path, setPath] = useState("");
  /** What is showing. Stays on the screen while the next folder is being read, so that nothing flickers. */
  const [listing, setListing] = useState<{ path: string; entries: DirEntry[]; unreadable: number } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [search, setSearch] = useState<{ hits: Found[]; more: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [naming, setNaming] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const changes = useChanges(place);
  const searching = text.trim() !== "";
  const atTop = !searching && path === "" && listing?.path === "";

  // Never before the files are on the screen: a look at the whole vault can take a while.
  const ready = listing !== null;
  const latest = useIndexed(place, "latest", { count: MOST }, ready).value;
  const counts = useIndexed(place, "counts", { path: listing?.path ?? "" }, ready).value;
  const [hidden, setHidden] = useHiddenPhotos();

  const failed = useCallback(
    (error: unknown) => {
      if (!isGoodbye(error)) notify(messageOf(error), "bad");
    },
    [notify],
  );

  useEffect(() => {
    let current = true;
    place.call("list", { path }).then(
      ({ entries, unreadable }) => {
        if (!current) return;
        setListing({ path, entries, unreadable });
        setProblem(null);
      },
      (error: unknown) => {
        if (!current || isGoodbye(error)) return;
        setListing({ path, entries: [], unreadable: 0 });
        setProblem(messageOf(error));
      },
    );
    return () => {
      current = false;
    };
  }, [place, path, attempt, changes]);

  useEffect(() => {
    if (!searching) return setSearch(null);
    let current = true;
    const timer = window.setTimeout(() => {
      place.call("search", { text: text.trim() }).then((found) => current && setSearch(found), failed);
    }, 200);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [place, text, searching, changes, failed]);


  const upload = async ({ items, folders }: Gathered) => {
    if (items.length === 0 && folders.length === 0) return;
    board.keep("files", () => ({ upload: null }));
    try {
      const summary = await jobs.start("Encrypting", (options) => place.call("upload", { items, folders }, options));
      if (summary.failures.length > 0 || summary.stopped) {
        board.keep("files", () => ({ upload: summary }), summary.stopped ? "The upload was stopped." : "Some files were not stored.", "bad");
      } else notify(items.length ? `Stored ${count(items.length, "file")}.` : `Made ${count(folders.length, "folder")}.`, "good");
    } catch (error) {
      failed(error);
    }
  };

  const items = useMemo((): Found[] => {
    const found = searching
      ? [...(search?.hits ?? [])]
      : (listing?.entries ?? []).map(({ name, kind, size, modifiedAt }) => ({ path: join(listing?.path ?? "", name), kind, size, modifiedAt }));
    return found.sort(inOrder);
  }, [searching, search, listing]);
  const folders = useMemo(() => items.filter(({ kind }) => kind === "directory"), [items]);
  const files = useMemo(() => items.filter(({ kind }) => kind === "file"), [items]);
  const { shown, sentinel } = useMore(files.length, 200);
  const someFiles = useMemo(() => files.slice(0, shown), [files, shown]);
  const heading = useHeading(items);
  const loading = searching ? search === null : listing === null || listing.path !== path;
  const segments = path ? path.split("/") : [];

  const photos = atTop && latest ? latest.items : NONE;
  const selection = useSelection(items, hidden ? NONE : photos);
  const actions = useFileActions({ page: "files", place, jobs, board, notify });
  const go = (next: string) => {
    selection.clear();
    setText("");
    setPath(next);
  };
  const open = (item: Found) => {
    if (item.kind === "directory") go(item.path);
    else actions.open(item, files);
  };
  const list = { among: items, selection, actions, onOpen: open, where: searching };

  return (
    <div
      className={dragging ? "dropzone dragging" : "dropzone"}
      onKeyDown={selection.onKeyDown}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        // Only clear when the pointer actually leaves the page, not when it crosses a child.
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        gatherDropped(event.dataTransfer, path).then(upload).catch(failed);
      }}
    >
      <div className="toolbar">
        <Upload label="Upload files" primary onFiles={(files) => void upload(gatherPicked(files, path))} />
        <Upload label="Upload folder" folder onFiles={(files) => void upload(gatherPicked(files, path))} />
        <button type="button" onClick={() => setNaming(true)}>
          New folder
        </button>
        <input
          type="search"
          aria-label="Search the vault"
          placeholder="Search the vault"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </div>

      {board.results.upload && (
        <UploadReport report={board.results.upload} onClose={() => board.keep("files", () => ({ upload: null }))} />
      )}
      <WorkReport page="files" board={board} />

      {photos.length > 0 && (
        <LatestPhotos
          place={place}
          photos={photos}
          hidden={hidden}
          onHide={setHidden}
          selection={selection}
          onOpen={(item) => actions.open(item, photos)}
          onAll={onPhotos}
        />
      )}
      <SelectionBar selection={selection} onOpen={open} onSave={actions.save} onAsk={actions.ask} />

      <h2 className="crumbs" tabIndex={-1} ref={heading}>
        {searching ? (
          "Search results"
        ) : (
          <nav aria-label="Folder">
            {segments.length === 0 ? (
              <span aria-current="page">All files</span>
            ) : (
              <>
                <button type="button" onClick={() => go("")}>
                  All files
                </button>
                {segments.map((segment, index) => (
                  <span key={index} className="crumb">
                    <span className="sep" aria-hidden>
                      /
                    </span>
                    {index === segments.length - 1 ? (
                      <span aria-current="page">{segment}</span>
                    ) : (
                      <button type="button" onClick={() => go(segments.slice(0, index + 1).join("/"))}>
                        {segment}
                      </button>
                    )}
                  </span>
                ))}
              </>
            )}
          </nav>
        )}
      </h2>

      {problem && !searching && <Problem text={problem} onAgain={() => setAttempt(attempt + 1)} />}
      {!searching && listing !== null && listing.unreadable > 0 && (
        <p className="notice">
          {count(listing.unreadable, "stored item")} in this folder cannot be read.{" "}
          <button type="button" className="link" onClick={onCheck}>
            Check the vault
          </button>
        </p>
      )}

      <div className="lists" aria-busy={loading}>
        {folders.length > 0 && (
          <section className="panel" aria-labelledby="folders-title">
            <h3 id="folders-title">Folders</h3>
            <EntryList items={folders} {...list} counts={!searching && counts?.path === listing?.path ? counts?.files : null} />
          </section>
        )}
        {files.length > 0 && (
          <section className="panel" aria-labelledby="files-title">
            <h3 id="files-title">Files</h3>
            <EntryList items={someFiles} {...list} />
            {sentinel}
          </section>
        )}
        {items.length > 0 ? null : loading ? (
          <p className="hint">{searching ? "Searching…" : "Opening…"}</p>
        ) : searching ? (
          <p className="hint">Nothing in the vault has “{text.trim()}” in its name.</p>
        ) : problem ? null : (
          <div className="panel empty">
            <LockMark state="unlocked" size={58} idPrefix="empty" />
            <strong>This folder is empty</strong>
            <p>Drop files or folders here.</p>
          </div>
        )}
        {searching && search?.more && <p className="hint">There are more. Type a longer part of the name.</p>}
      </div>

      {naming && (
        <NameDialog
          title="New folder"
          confirm="Create folder"
          onName={(name) => place.call("mkdir", { path: join(path, name) })}
          onClose={() => setNaming(false)}
        />
      )}
      {actions.dialog}
    </div>
  );
}

function Upload({
  label,
  folder,
  primary,
  onFiles,
}: {
  label: string;
  folder?: boolean;
  primary?: boolean;
  onFiles: (files: FileList | null) => void;
}) {
  return (
    <label className={primary ? "filebutton primary" : "filebutton"}>
      {label}
      <input
        type="file"
        multiple
        className="hidden-input"
        {...(folder ? { webkitdirectory: "" } : {})}
        onChange={(event) => {
          onFiles(event.target.files);
          event.target.value = ""; // so that choosing the same file again is a change as well
        }}
      />
    </label>
  );
}
