/** What did not work out, by name and with the reason. Stays until somebody closes it. */

import type { Failure, UploadSummary } from "./protocol.ts";
import type { Page, ResultBoard } from "./results.ts";
import { count } from "./format.ts";

export function Report({
  text,
  failures,
  stopped,
  onClose,
}: {
  text: string;
  failures: Failure[];
  /** Why the rest was not tried. */
  stopped: string | null;
  onClose: () => void;
}) {
  return (
    <div className={failures.length > 0 ? "notice bad" : "notice"} role="alert">
      <strong>{text}</strong>
      {stopped && failures.every((failure) => failure.reason !== stopped) && ` ${stopped}`}
      {failures.length > 0 && (
        <ul className="failures">
          {failures.map((failure, index) => (
            <li key={index}>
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

export function UploadReport({ report, onClose }: { report: UploadSummary; onClose: () => void }) {
  const { stored, failures, stopped, notTried } = report;
  const text = [
    `${count(stored.length, "file")} stored`,
    failures.length > 0 ? `${failures.length} not stored` : "",
    notTried > 0 ? `${notTried} left out` : "",
  ];
  return <Report text={`${text.filter(Boolean).join(", ")}.`} failures={failures} stopped={stopped} onClose={onClose} />;
}

/** For something that was done with several files, on the page where it was begun. */
export function WorkReport({ page, board }: { page: Page; board: ResultBoard }) {
  const { work } = board.results;
  if (work?.page !== page) return null;
  return <Report {...work} onClose={() => board.keep(page, () => ({ work: null }))} />;
}
