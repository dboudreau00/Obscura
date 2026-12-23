/** Is everything there, and how to get everything out again. */

import { useState } from "react";

import type { ExportSummary, FsckReport } from "@obscura/crypto-core";

import type { Notify } from "./Toasts.tsx";
import { useAction } from "./actions.ts";
import { count, formatBytes, save, today } from "./format.ts";
import type { Jobs } from "./jobs.ts";
import type { OpenPlace } from "./vaultClient.ts";

export function CheckExport({ place, jobs, notify }: { place: OpenPlace; jobs: Jobs; notify: Notify }) {
  return (
    <>
      <Check place={place} jobs={jobs} notify={notify} />
      <Export place={place} jobs={jobs} />
    </>
  );
}

function Check({ place, jobs, notify }: { place: OpenPlace; jobs: Jobs; notify: Notify }) {
  const [report, setReport] = useState<FsckReport | null>(null);
  const action = useAction();

  const check = (deep: boolean) =>
    void action.run(async () => {
      setReport(null);
      setReport((await jobs.start("Checking", (options) => place.call("check", { deep }, options))).report);
    });

  return (
    <section className="panel">
      <h2>Check</h2>
      <p>
        Looks for files that are damaged or cannot be reached. The full check reads every file from beginning to end.
        Neither of them changes anything.
      </p>
      <div className="actions">
        <button type="button" disabled={action.busy} onClick={() => check(true)}>
          Full check
        </button>
        <button type="button" disabled={action.busy} onClick={() => check(false)}>
          Quick check
        </button>
      </div>
      {action.error && (
        <p className="error" role="alert">
          {action.error}
        </p>
      )}
      {report && (
        <div className={report.healthy ? "notice" : "notice bad"} role="status">
          <strong>{report.healthy ? "Everything is in order." : `${count(report.findings.length, "problem")} found.`}</strong>
          <p>
            Looked at {count(report.checkedFiles, "file")} in {count(report.directories, "folder")}, {formatBytes(report.totalCiphertextBytes)}.
          </p>
          {!report.healthy && (
            <>
              <ul className="failures">
                {report.findings.map((finding) => (
                  <li key={`${finding.kind}:${finding.objectPath}`}>
                    <span>{finding.vaultPath ?? finding.objectPath}</span> {finding.detail}
                  </li>
                ))}
              </ul>
              {report.findings.some((finding) => finding.repairable) && (
                <div className="actions">
                  <button
                    type="button"
                    disabled={action.busy}
                    onClick={() =>
                      void action.run(async () => {
                        const { repaired, skipped } = await place.call("repair", {});
                        setReport(null);
                        notify(`Repaired ${repaired}.${skipped ? ` ${skipped} left as they are.` : ""}`, skipped ? "info" : "good");
                      })
                    }
                  >
                    Repair what can be repaired
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function Export({ place, jobs }: { place: OpenPlace; jobs: Jobs }) {
  const [summary, setSummary] = useState<ExportSummary | null>(null);
  const action = useAction();

  return (
    <section className="panel">
      <h2>Export</h2>
      <p>
        Saves all files and folders as one .zip file. They are not encrypted in there, so anybody who gets hold of it
        can read them. The trash is left out.
      </p>
      <div className="actions">
        <button
          type="button"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              setSummary(null);
              const { summary, blob } = await jobs.start("Exporting", (options) => place.call("export", {}, options));
              save(blob, `obscura-export-${today()}.zip`);
              setSummary(summary);
            })
          }
        >
          Export everything
        </button>
      </div>
      {action.error && (
        <p className="error" role="alert">
          {action.error}
        </p>
      )}
      {summary && (
        <div className={summary.failures.length > 0 ? "notice bad" : "notice"} role="status">
          <strong>
            {count(summary.files, "file")} exported, {formatBytes(summary.bytes)}
            {summary.failures.length > 0 ? `, ${summary.failures.length} could not be read` : ""}.
          </strong>
          {summary.failures.length > 0 && (
            <ul className="failures">
              {summary.failures.map((failure) => (
                <li key={failure.path}>
                  <span>{failure.path}</span> {failure.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
