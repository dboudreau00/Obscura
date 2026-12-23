/** The files of an open vault. */

import { useCallback, useEffect, useState } from "react";

import type { DirEntry } from "@obscura/crypto-core";

import { Info } from "./Info.tsx";
import { LockMark } from "./LockMark.tsx";
import type { ToastTone } from "./Toasts.tsx";
import { isGoodbye, messageOf } from "./actions.ts";
import { gatherDropped, gatherPicked, type Gathered } from "./dropped.ts";
import { count, formatBytes, save } from "./format.ts";
import type { Jobs } from "./jobs.ts";
import type { OpenPlace } from "./vaultClient.ts";

export function Files({
  place,
  jobs,
  notify,
}: {
  place: OpenPlace;
  jobs: Jobs;
  notify: (message: string, tone?: ToastTone, action?: { label: string; run: () => void }) => void;
}) {
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [filter, setFilter] = useState("");
  const [dragging, setDragging] = useState(false);
  const [loading, setLoading] = useState(true);

  const failed = useCallback(
    (error: unknown) => {
      if (!isGoodbye(error)) notify(messageOf(error), "bad");
    },
    [notify],
  );

  const refresh = useCallback(
    async (next = path) => {
      try {
        const { entries } = await place.call("list", { path: next });
        setEntries(entries);
        setPath(next);
      } catch (error) {
        failed(error);
      } finally {
        setLoading(false);
      }
    },
    [place, path, failed],
  );

  useEffect(() => {
    void refresh("");
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const upload = async ({ items, folders }: Gathered) => {
    if (items.length === 0 && folders.length === 0) return;
    try {
      const { stored, failures, stopped, notTried } = await jobs.start("Encrypting", (options) =>
        place.call("upload", { items, folders }, options),
      );
      if (failures.length === 0 && !stopped) notify(`Stored ${count(stored.length, "file")}.`, "good");
      else {
        const first = failures[0];
        notify(
          [
            `Stored ${count(stored.length, "file")}.`,
            first ? `${count(failures.length, "file")} not stored: ${first.path}: ${first.reason}` : "",
            stopped && notTried > 0 ? `${count(notTried, "file")} left out. ${stopped}` : "",
          ]
            .filter(Boolean)
            .join(" "),
          "bad",
        );
      }
    } catch (error) {
      failed(error);
    }
    await refresh();
  };

  const remove = async (name: string) => {
    const full = path ? `${path}/${name}` : name;
    try {
      const { entry } = await place.call("remove", { path: full });
      notify(`Moved ${name} to the trash.`, "info", {
        label: "Undo",
        run: () =>
          void place
            .call("trashRestore", { id: entry.id })
            .then(({ path: restored }) => notify(`Restored ${restored}.`, "good"), failed)
            .then(() => refresh()),
      });
    } catch (error) {
      failed(error);
    }
    await refresh();
  };

  const download = async (name: string) => {
    const full = path ? `${path}/${name}` : name;
    try {
      const { blob } = await jobs.start("Decrypting", (options) => place.call("download", { path: full }, options));
      save(blob, name);
    } catch (error) {
      failed(error);
    }
  };

  const exportEverything = async () => {
    try {
      const { summary, blob } = await jobs.start("Exporting", (options) => place.call("export", {}, options));
      save(blob, `obscura-export-${new Date().toISOString().slice(0, 10)}.zip`);
      notify(
        `Exported ${count(summary.files, "file")} (${formatBytes(summary.bytes)})` +
          (summary.failures.length ? `. ${summary.failures.length} could not be read.` : "."),
        summary.failures.length ? "bad" : "good",
      );
    } catch (error) {
      failed(error);
    }
  };

  const newFolder = async () => {
    const name = prompt("New folder name");
    if (!name) return;
    try {
      await place.call("mkdir", { path: path ? `${path}/${name}` : name });
    } catch (error) {
      failed(error);
    }
    await refresh();
  };

  const segments = path ? path.split("/") : [];
  const needle = filter.trim().toLowerCase();
  const visible = needle
    ? entries.filter((entry) => entry.name.toLowerCase().includes(needle))
    : entries;

  return (
    <section
      className={dragging ? "panel dropzone dragging" : "panel dropzone"}
      onDragOver={(event) => {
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
        void gatherDropped(event.dataTransfer, path).then(upload).catch(failed);
      }}
    >
      <div className="row">
        <nav className="crumbs">
          <button onClick={() => void refresh("")}>Vault</button>
          {segments.map((segment, index) => (
            <span key={index} style={{ display: "contents" }}>
              <span className="sep">/</span>
              {index === segments.length - 1 ? (
                <span className="here">{segment}</span>
              ) : (
                <button onClick={() => void refresh(segments.slice(0, index + 1).join("/"))}>
                  {segment}
                </button>
              )}
            </span>
          ))}
        </nav>
        <input
          type="search"
          placeholder="Filter this folder"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          style={{ maxWidth: 220 }}
        />
      </div>

      <div className="row">
        <label className="filebutton">
          Upload files
          <input
            type="file"
            multiple
            className="hidden-input"
            onChange={(event) => {
              void upload(gatherPicked(event.target.files, path));
              event.target.value = ""; // so that choosing the same file again is a change as well
            }}
          />
        </label>
        <label className="filebutton">
          Upload folder
          <input
            type="file"
            multiple
            className="hidden-input"
            {...{ webkitdirectory: "" }}
            onChange={(event) => {
              void upload(gatherPicked(event.target.files, path));
              event.target.value = "";
            }}
          />
        </label>
        <button className="ghost" onClick={() => void newFolder()}>
          New folder
        </button>
        <span style={{ flex: 1 }} />
        <button className="ghost" onClick={() => void exportEverything()}>
          Export everything
        </button>
        <Info title="What an export gives you" label="about exporting">
          <p>
            A ZIP of your files, <strong>decrypted</strong>, readable by anything. This is the escape
            hatch: it is what makes the vault a place you keep things rather than a place they get
            stuck.
          </p>
          <p>
            The archive has no protection of its own. Treat the downloaded file the way you would
            treat the originals, and delete it when you are done with it.
          </p>
          <p>Deleted files in the trash are deliberately left out.</p>
        </Info>
      </div>

      {loading ? (
        <ul className="entries">
          {[0, 1, 2].map((i) => (
            <li key={i}>
              <span className="skeleton" style={{ width: `${45 - i * 8}%` }} />
            </li>
          ))}
        </ul>
      ) : entries.length === 0 ? (
        <div className="empty">
          <LockMark state="unlocked" size={58} idPrefix="empty" />
          <strong>This folder is empty</strong>
          <p>
            Drop files anywhere on this panel, or use Upload. They are encrypted here, in this tab,
            before anything is sent.
          </p>
        </div>
      ) : visible.length === 0 ? (
        <div className="empty">
          <strong>Nothing here matches “{filter}”</strong>
          <p>{entries.length} item(s) in this folder.</p>
        </div>
      ) : (
        <ul className="entries stagger">
          {visible.map((entry) => (
            <li key={entry.storedName}>
              <button
                type="button"
                className={entry.kind === "directory" ? "name dir" : "name"}
                onClick={() =>
                  entry.kind === "directory"
                    ? void refresh(path ? `${path}/${entry.name}` : entry.name)
                    : void download(entry.name)
                }
              >
                <span className="glyph" aria-hidden>
                  {entry.kind === "directory" ? "▸" : "◆"}
                </span>
                <span className="label">{entry.name}</span>
              </button>
              <span className="row" style={{ margin: 0, gap: 6 }}>
                <span className="meta">{entry.size === undefined ? "" : formatBytes(entry.size)}</span>
                {entry.kind === "file" && (
                  <button className="quiet" onClick={() => void remove(entry.name)}>
                    delete
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
