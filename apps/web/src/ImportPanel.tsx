/** Bring a Google Photos library in, from the archives Google makes of it. */

import { useState } from "react";

import type { Notify, ToastTone } from "./Toasts.tsx";
import { isGoodbye, messageOf } from "./actions.ts";
import { count } from "./format.ts";
import type { Jobs } from "./jobs.ts";
import { PageHead } from "./pages.tsx";
import type { ResultBoard, Results } from "./results.ts";
import type { OpenPlace } from "./vaultClient.ts";

export function ImportPanel({
  place,
  jobs,
  board,
  notify,
}: {
  place: OpenPlace;
  jobs: Jobs;
  board: ResultBoard;
  notify: Notify;
}) {
  const [dragging, setDragging] = useState(false);

  const keep = (outcome: Results["imports"][number], message: string, tone: ToastTone) =>
    board.keep("import", (all) => ({ imports: [...all.imports, outcome] }), message, tone);

  const importAll = async (files: File[]) => {
    const archives = files.filter((file) => /\.zip$/i.test(file.name));
    if (archives.length < files.length) {
      notify("Only .zip archives can be imported. Choose that format when you ask Google for the export.", "bad");
    }
    for (const file of archives) {
      try {
        const summary = await jobs.start(`Importing ${file.name}`, (options) => place.call("importTakeout", { file }, options));
        const message = summary.failed
          ? `Some of ${file.name} was not stored.`
          : `${summary.stopped ? "Stopped importing" : "Imported"} ${file.name}.`;
        keep({ archive: file.name, summary, error: null }, message, summary.failed ? "bad" : "good");
        if (summary.stopped) break;
      } catch (error) {
        if (isGoodbye(error)) return;
        keep({ archive: file.name, summary: null, error: messageOf(error) }, `${file.name} was not imported.`, "bad");
      }
    }
  };

  return (
    <>
      <PageHead title="Import from Google Photos" />
      <section
        className={dragging ? "panel dropzone dragging" : "panel dropzone"}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          void importAll([...event.dataTransfer.files]);
        }}
      >
        <ol className="steps">
          <li>
            Open <code>takeout.google.com</code>, choose Google Photos and the .zip format.
          </li>
          <li>Download every part when Google says they are ready.</li>
          <li>Drop them here, or choose them below.</li>
        </ol>
        <p className="hint">
          Dates, places, people and albums come along. You can stop at any time and go on later with the same files.
          Nothing is deleted from Google Photos.
        </p>
        <div className="actions">
          <label className="filebutton primary">
            Choose .zip files
            <input
              type="file"
              accept=".zip,application/zip"
              multiple
              className="hidden-input"
              onChange={(event) => {
                void importAll([...(event.target.files ?? [])]);
                event.target.value = "";
              }}
            />
          </label>
        </div>

        {board.results.imports.map(({ archive, summary, error }, index) => (
          <div className={error || summary?.failed ? "notice bad" : "notice"} key={index} role="status">
            <strong>{archive}</strong>
            {error && <p>{error}</p>}
            {summary && (
              <>
                <p>
                  {[
                    `${count(summary.imported, "item")} stored`,
                    summary.duplicates ? `${summary.duplicates} already there from another album` : "",
                    summary.skipped ? `${summary.skipped} imported before` : "",
                    summary.withoutMetadata ? `${summary.withoutMetadata} without date and place` : "",
                    summary.failed ? `${summary.failed} not stored` : "",
                  ]
                    .filter(Boolean)
                    .join(", ")}
                  .{summary.stopped ? " Stopped before the end. Choose the same file again to go on." : ""}
                </p>
                {summary.failures.length > 0 && (
                  <ul className="failures">
                    {summary.failures.map((failure) => (
                      <li key={failure.entry}>
                        <span>{failure.entry}</span> {failure.reason}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        ))}
      </section>
    </>
  );
}
