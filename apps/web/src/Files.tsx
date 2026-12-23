/** The files of an open vault: one folder at a time, or everything with a certain name. */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import type { DirEntry } from "@obscura/crypto-core";

import { Dialog } from "./Dialog.tsx";
import { Glyph } from "./Glyph.tsx";
import { MoveDialog } from "./MoveDialog.tsx";
import { LockMark } from "./LockMark.tsx";
import { Menu } from "./Menu.tsx";
import { Preview } from "./Preview.tsx";
import { isGoodbye, messageOf, useAction } from "./actions.ts";
import { useChanges } from "./changes.ts";
import { gatherDropped, gatherPicked, type Gathered } from "./dropped.ts";
import { count, formatBytes, formatDate, save } from "./format.ts";
import type { Jobs } from "./jobs.ts";
import { folderOf, imageType, join, nameOf } from "./paths.ts";
import type { Found, UploadSummary } from "./protocol.ts";
import type { Notify } from "./Toasts.tsx";
import type { ResultBoard } from "./results.ts";
import type { OpenPlace } from "./vaultClient.ts";

/** Above this an image is saved instead of shown. The browser would need several times as much to decode it. */
const MAX_PREVIEW = 80 * 1024 * 1024;

/** Folders first, then the way the reader's language sorts, with 2 before 10. */
const collator = new Intl.Collator(undefined, { numeric: true });
const inOrder = (a: Found, b: Found): number =>
  a.kind === b.kind
    ? collator.compare(nameOf(a.path), nameOf(b.path)) || collator.compare(a.path, b.path)
    : a.kind === "directory"
      ? -1
      : 1;

type Asking =
  | { what: "new folder" }
  | { what: "rename" | "move" | "delete" | "preview"; item: Found };

export interface FilesProps {
  place: OpenPlace;
  jobs: Jobs;
  board: ResultBoard;
  notify: Notify;
  onCheck: () => void;
}

export function Files({ place, jobs, board, notify, onCheck }: FilesProps) {
  const [path, setPath] = useState("");
  /** What is showing. Stays on the screen while the next folder is being read, so that nothing flickers. */
  const [listing, setListing] = useState<{ path: string; entries: DirEntry[]; unreadable: number } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [search, setSearch] = useState<{ hits: Found[]; more: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [attempt, setAttempt] = useState(0);
  const changes = useChanges(place);
  const heading = useRef<HTMLHeadingElement>(null);
  const searching = text.trim() !== "";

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

  // A row that is gone takes the focus with it, and then a keyboard starts from the top of the page again.
  useEffect(() => {
    if (document.activeElement === document.body) heading.current?.focus();
  }, [listing, search]);

  const go = (next: string) => {
    setText("");
    setPath(next);
  };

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

  const fetchFile = async (item: Found): Promise<Blob> =>
    (await jobs.start("Decrypting", (options) => place.call("download", { path: item.path }, options))).blob;

  const saveFile = (item: Found) => void fetchFile(item).then((blob) => save(blob, nameOf(item.path)), failed);

  const open = (item: Found) => {
    if (item.kind === "directory") go(item.path);
    else if (imageType(item.path) && (item.size ?? 0) <= MAX_PREVIEW) setAsking({ what: "preview", item });
    else saveFile(item);
  };

  const remove = async (item: Found) => {
    const { ids, keptFolders } = await place.call("remove", { path: item.path, kind: item.kind });
    const undo = async () => {
      const { paths } = await place.call("trashRestore", { ids });
      notify(paths.length === 1 ? `Restored ${paths[0]}.` : `Restored ${count(paths.length, "file")}.`, "good");
    };
    notify(
      `Moved ${nameOf(item.path)} to the trash.` +
        (keptFolders.length ? " Something in it cannot be read, so the folder itself is still there." : ""),
      "info",
      ids.length ? { label: "Undo", run: () => void undo().catch(failed) } : undefined,
    );
  };

  const items = useMemo((): Found[] => {
    const found = searching
      ? [...(search?.hits ?? [])]
      : (listing?.entries ?? []).map(({ name, kind, size, modifiedAt }) => ({ path: join(listing?.path ?? "", name), kind, size, modifiedAt }));
    return found.sort(inOrder);
  }, [searching, search, listing]);
  const loading = searching ? search === null : listing === null || listing.path !== path;
  const images = items.filter((item) => item.kind === "file" && imageType(item.path) && (item.size ?? 0) <= MAX_PREVIEW);
  const segments = path ? path.split("/") : [];

  return (
    <section
      className={dragging ? "panel dropzone dragging" : "panel dropzone"}
      aria-label="Files"
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        // Only clear when the pointer actually leaves the panel, not when it crosses a child.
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
        <button type="button" onClick={() => setAsking({ what: "new folder" })}>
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

      {problem && !searching && (
        <p className="error" role="alert">
          {problem}{" "}
          <button type="button" className="link" onClick={() => setAttempt(attempt + 1)}>
            Try again
          </button>
        </p>
      )}
      {!searching && listing !== null && listing.unreadable > 0 && (
        <p className="notice">
          {count(listing.unreadable, "stored item")} in this folder cannot be read.{" "}
          <button type="button" className="link" onClick={onCheck}>
            Check the vault
          </button>
        </p>
      )}

      <div aria-busy={loading}>
        {items.length > 0 ? (
          <ul className="entries">
            {items.map((item) => (
              <Row
                key={`${item.kind}:${item.path}`}
                item={item}
                where={searching ? folderOf(item.path) || "All files" : null}
                onOpen={() => open(item)}
                onSave={() => saveFile(item)}
                onAsk={(what) =>
                  what === "delete" && item.kind === "file" ? void remove(item).catch(failed) : setAsking({ what, item })
                }
              />
            ))}
          </ul>
        ) : loading ? (
          <p className="hint">{searching ? "Searching…" : "Opening…"}</p>
        ) : searching ? (
          <p className="hint">Nothing in the vault has “{text.trim()}” in its name.</p>
        ) : problem ? null : (
          <div className="empty">
            <LockMark state="unlocked" size={58} idPrefix="empty" />
            <strong>This folder is empty</strong>
            <p>Drop files or folders here.</p>
          </div>
        )}
        {searching && search?.more && <p className="hint">There are more. Type a longer part of the name.</p>}
      </div>

      {asking?.what === "new folder" && (
        <NameDialog
          title="New folder"
          confirm="Create folder"
          onName={(name) => place.call("mkdir", { path: join(path, name) })}
          onClose={() => setAsking(null)}
        />
      )}
      {asking?.what === "rename" && (
        <NameDialog
          title={`Rename “${nameOf(asking.item.path)}”`}
          confirm="Rename"
          value={nameOf(asking.item.path)}
          onName={(name) =>
            place.call("move", {
              from: asking.item.path,
              to: join(folderOf(asking.item.path), name),
              kind: asking.item.kind,
            })
          }
          onClose={() => setAsking(null)}
        />
      )}
      {asking?.what === "move" && (
        <MoveDialog place={place} item={asking.item} onClose={() => setAsking(null)} />
      )}
      {asking?.what === "delete" && (
        <DeleteFolder item={asking.item} onDelete={() => remove(asking.item)} onClose={() => setAsking(null)} />
      )}
      {asking?.what === "preview" && (
        <Preview
          item={asking.item}
          items={images}
          load={fetchFile}
          onShow={(item) => setAsking({ what: "preview", item })}
          onSave={(blob, item) => save(blob, nameOf(item.path))}
          onClose={() => setAsking(null)}
        />
      )}
    </section>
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

function Row({
  item,
  where,
  onOpen,
  onSave,
  onAsk,
}: {
  item: Found;
  where: string | null;
  onOpen: () => void;
  onSave: () => void;
  onAsk: (what: "rename" | "move" | "delete") => void;
}) {
  const name = nameOf(item.path);
  const isFolder = item.kind === "directory";
  const details: ReactNode[] = [
    where,
    item.size === undefined ? null : formatBytes(item.size),
    isFolder || item.modifiedAt === undefined ? null : formatDate(item.modifiedAt),
  ].filter(Boolean);
  return (
    <li>
      <button type="button" className={isFolder ? "name dir" : "name"} onClick={onOpen}>
        <Glyph kind={isFolder ? "folder" : imageType(item.path) ? "image" : "file"} />
        <span className="label">{name}</span>
      </button>
      <span className="details">
        {details.map((detail, index) => (
          <span key={index}>{detail}</span>
        ))}
      </span>
      <Menu
        label={`Actions for ${name}`}
        items={[
          ...(isFolder ? [] : [{ label: "Save to this device", run: onSave }]),
          { label: "Rename", run: () => onAsk("rename") },
          { label: "Move", run: () => onAsk("move") },
          { label: "Delete", danger: true, run: () => onAsk("delete") },
        ]}
      >
        <span aria-hidden>⋯</span>
      </Menu>
    </li>
  );
}

function UploadReport({ report, onClose }: { report: UploadSummary; onClose: () => void }) {
  const { stored, failures, stopped, notTried } = report;
  return (
    <div className={failures.length > 0 ? "notice bad" : "notice"} role="alert">
      <strong>
        {[
          `${count(stored.length, "file")} stored`,
          failures.length > 0 ? `${failures.length} not stored` : "",
          notTried > 0 ? `${notTried} left out` : "",
        ]
          .filter(Boolean)
          .join(", ")}
        .
      </strong>
      {stopped && failures.every((failure) => failure.reason !== stopped) && ` ${stopped}`}
      {failures.length > 0 && (
        <ul className="failures">
          {failures.map((failure) => (
            <li key={failure.path}>
              <span>{failure.path}</span> {failure.reason}
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

function NameDialog({
  title,
  confirm,
  value = "",
  onName,
  onClose,
}: {
  title: string;
  confirm: string;
  value?: string;
  onName: (name: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState(value);
  const action = useAction();
  const id = useId();
  const field = useRef<HTMLInputElement>(null);

  // Without the extension: that is the part people want to keep.
  useEffect(() => {
    const dot = value.lastIndexOf(".");
    field.current?.setSelectionRange(0, dot > 0 ? dot : value.length);
  }, [value]);

  return (
    <Dialog
      title={title}
      confirm={confirm}
      disabled={!name.trim() || name === value}
      action={action}
      onConfirm={async () => {
        // The vault would take it for a folder and a file in it.
        if (name.includes("/")) throw new Error("a name cannot have a slash in it");
        await onName(name.trim());
      }}
      onClose={onClose}
    >
      <label htmlFor={id}>Name</label>
      <input id={id} ref={field} value={name} autoFocus autoComplete="off" onChange={(event) => setName(event.target.value)} />
    </Dialog>
  );
}

function DeleteFolder({ item, onDelete, onClose }: { item: Found; onDelete: () => Promise<void>; onClose: () => void }) {
  const action = useAction();
  return (
    <Dialog title={`Delete “${nameOf(item.path)}”?`} confirm="Move to trash" danger action={action} onConfirm={onDelete} onClose={onClose}>
      <p>The folder goes, and every file in it goes to the trash. You can restore them from there.</p>
    </Dialog>
  );
}
