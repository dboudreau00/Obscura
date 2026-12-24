/** Is everything there, and how to get everything out again. */

import type { Notify } from "./Toasts.tsx";
import { isGoodbye, useAction } from "./actions.ts";
import { count, formatBytes, save, today } from "./format.ts";
import type { Jobs } from "./jobs.ts";
import { PageHead } from "./pages.tsx";
import type { ResultBoard } from "./results.ts";
import type { OpenPlace } from "./vaultClient.ts";

interface Props {
  place: OpenPlace;
  jobs: Jobs;
  board: ResultBoard;
  notify: Notify;
}

export function CheckExport(props: Props) {
  return (
    <>
      <PageHead title="Check and export" />
      <div className="grid">
        <Check {...props} />
        <Export {...props} />
      </div>
    </>
  );
}

/** An action whose failure is heard of on other pages as well: a check of a large vault takes its time. */
const useLongAction = (board: ResultBoard) => useAction((message, error) => void (isGoodbye(error) || board.failed("check", message)));

function Check({ place, jobs, board, notify }: Props) {
  const report = board.results.check;
  const action = useLongAction(board);

  const check = (deep: boolean) =>
    void action.run(async () => {
      board.keep("check", () => ({ check: null }));
      const { report } = await jobs.start("Checking", (options) => place.call("check", { deep }, options));
      const message = report.healthy ? "The check is done. Everything is in order." : "The check has found problems.";
      board.keep("check", () => ({ check: report }), message, report.healthy ? "good" : "bad");
    });

  return (
    <section className="panel">
      <h2>Check</h2>
      <p>
        Looks for files that are damaged or cannot be reached. The full check reads every file from beginning to end.
        Neither of them changes anything.
      </p>
      <div className="actions">
        <button type="button" className="primary" disabled={action.busy} onClick={() => check(true)}>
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
                        board.keep("check", () => ({ check: null }));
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

function Export({ place, jobs, board }: Props) {
  const summary = board.results.export;
  const action = useLongAction(board);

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
              board.keep("check", () => ({ export: null }));
              const { summary, blob } = await jobs.start("Exporting", (options) => place.call("export", {}, options));
              save(blob, `obscura-export-${today()}.zip`);
              const failed = summary.failures.length > 0;
              const message = failed ? "Some files could not be exported." : "The export is done.";
              board.keep("check", () => ({ export: summary }), message, failed ? "bad" : "good");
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
