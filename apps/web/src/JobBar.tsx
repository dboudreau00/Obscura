/** What is running, how far it is, and the button that stops it. */

import { formatBytes } from "./format.ts";
import type { Jobs } from "./jobs.ts";

export function JobBar({ jobs }: { jobs: Jobs }) {
  const job = jobs.current;
  if (!job) return null;
  const { progress } = job;
  // Bytes say more than files: one of forty can be a holiday video.
  const share = progress?.totalBytes
    ? (progress.bytes ?? 0) / progress.totalBytes
    : progress?.total
      ? progress.done / progress.total
      : null;
  const percent = share === null ? null : Math.min(100, Math.round(share * 100));
  const numbers = [
    progress && progress.total > 1 ? `${Math.min(progress.done + 1, progress.total)} of ${progress.total}` : "",
    progress && !progress.total && progress.done ? `${progress.done} done` : "",
    progress?.bytes ? formatBytes(progress.bytes) + (progress.totalBytes ? ` of ${formatBytes(progress.totalBytes)}` : "") : "",
    job.waiting ? `${job.waiting} more waiting` : "",
  ].filter(Boolean);

  return (
    <aside className="jobbar panel" aria-label="Running">
      <div className="jobbar-text">
        <strong>{job.stopping ? "Stopping…" : job.label}</strong>
        <span className="item">{progress?.item}</span>
        <span className="numbers">{numbers.join(" · ")}</span>
      </div>
      <div
        className={percent === null ? "bar indeterminate" : "bar"}
        role="progressbar"
        aria-label={job.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
      >
        <span style={percent === null ? undefined : { width: `${percent}%` }} />
      </div>
      <button type="button" className="ghost" onClick={jobs.stop} disabled={job.stopping}>
        Stop
      </button>
    </aside>
  );
}
