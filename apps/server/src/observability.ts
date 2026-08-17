/**
 * Structured logging and metrics.
 *
 * A zero-knowledge server has an unusual logging constraint: the most useful debugging information
 * is exactly the information it promises never to hold. So the rule here is not "redact secrets
 * before logging" — that is a filter someone eventually forgets to update — but **an allowlist**:
 * `log()` takes a fixed set of fields and nothing else reaches the output. There is no way to pass
 * a request body through it, because there is no parameter that accepts one.
 *
 * Output is one JSON object per line, which is what every log shipper on earth already parses, and
 * what makes `grep '"level":"error"'` work on a box with nothing installed.
 */

import { randomUUID } from "node:crypto";

export type Level = "debug" | "info" | "warn" | "error";

const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MIN_LEVEL = LEVELS[(process.env.OBSCURA_LOG_LEVEL as Level) ?? "info"] ?? LEVELS.info;

/** The only fields that can be logged. Adding one is a deliberate act, which is the point. */
export interface LogFields {
  requestId?: string;
  method?: string;
  path?: string;
  status?: number;
  durationMs?: number;
  /** User id — an opaque `usr_…`, never an email. */
  userId?: string;
  event?: string;
  outcome?: "success" | "failure";
  reason?: string;
  count?: number;
}

let silent = process.env.OBSCURA_LOG_SILENT === "1";

/** Tests set this to keep output readable; nothing else should. */
export function setSilent(value: boolean): void {
  silent = value;
}

export function log(level: Level, message: string, fields: LogFields = {}): void {
  if (silent || LEVELS[level] < MIN_LEVEL) return;
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...fields,
  });
  if (level === "error" || level === "warn") process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

export function newRequestId(): string {
  return randomUUID();
}

// ── metrics ─────────────────────────────────────────────────────────────────────
//
// Deliberately tiny and dependency-free: four counters and one histogram, exposed in Prometheus
// text format. Anything richer would mean a client library, and the operationally useful questions
// here are only "is it up", "is it erroring", and "is it slow".

const counters = new Map<string, number>();
const durationBuckets = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
const durationCounts = new Array<number>(durationBuckets.length + 1).fill(0);
let durationSum = 0;
let durationTotal = 0;

function key(name: string, labels: Record<string, string>): string {
  const rendered = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${v.replace(/"/g, "")}"`)
    .join(",");
  return rendered ? `${name}{${rendered}}` : name;
}

export function increment(name: string, labels: Record<string, string> = {}, by = 1): void {
  const k = key(name, labels);
  counters.set(k, (counters.get(k) ?? 0) + by);
}

export function observeDuration(ms: number): void {
  durationSum += ms;
  durationTotal++;
  const index = durationBuckets.findIndex((bound) => ms <= bound);
  durationCounts[index === -1 ? durationBuckets.length : index]! += 1;
}

/**
 * Prometheus exposition format.
 *
 * Note what is *not* here: no per-user labels, no paths with ids substituted in. A metrics endpoint
 * is usually the least-protected surface on a service, and a counter labelled with a user id turns
 * it into a directory of who has an account.
 */
export function renderMetrics(): string {
  const lines: string[] = [];

  lines.push("# HELP obscura_requests_total HTTP requests handled, by method and status class.");
  lines.push("# TYPE obscura_requests_total counter");
  for (const [k, value] of [...counters].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`${k} ${value}`);
  }

  lines.push("# HELP obscura_request_duration_ms Request duration in milliseconds.");
  lines.push("# TYPE obscura_request_duration_ms histogram");
  let cumulative = 0;
  durationBuckets.forEach((bound, index) => {
    cumulative += durationCounts[index] ?? 0;
    lines.push(`obscura_request_duration_ms_bucket{le="${bound}"} ${cumulative}`);
  });
  cumulative += durationCounts[durationBuckets.length] ?? 0;
  lines.push(`obscura_request_duration_ms_bucket{le="+Inf"} ${cumulative}`);
  lines.push(`obscura_request_duration_ms_sum ${durationSum}`);
  lines.push(`obscura_request_duration_ms_count ${durationTotal}`);

  lines.push("# HELP obscura_uptime_seconds Seconds since this process started.");
  lines.push("# TYPE obscura_uptime_seconds gauge");
  lines.push(`obscura_uptime_seconds ${Math.floor(process.uptime())}`);

  return `${lines.join("\n")}\n`;
}

/** Test support only. */
export function resetMetrics(): void {
  counters.clear();
  durationCounts.fill(0);
  durationSum = 0;
  durationTotal = 0;
}

/**
 * Bucket a status code for metrics labels.
 *
 * Per-code labels would be higher cardinality for no benefit — nobody alerts on "how many 418s",
 * they alert on "how many 5xx".
 */
export function statusClass(status: number): string {
  return `${Math.floor(status / 100)}xx`;
}
