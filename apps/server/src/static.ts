/**
 * Static file serving for the built web console.
 *
 * Optional, and off unless `OBSCURA_STATIC_DIR` is set. It exists so self-hosting is one container
 * rather than "run this, and also figure out a web server, and also get CORS right between them" —
 * for a product whose pitch is "do not trust a big provider", a self-host path that takes an
 * afternoon is not a self-host path.
 *
 * The console is a static SPA that talks to the API on the same origin, so serving both from one
 * process also removes cross-origin configuration entirely.
 */

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { pipeline } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

/**
 * Content-Security-Policy for the console itself.
 *
 * Stricter than a typical SPA needs, and each clause is load-bearing for this app specifically:
 *  - `connect-src 'self'` — the console must only talk to its own origin and, where Google Drive is set up,
 *    to the Drive API. Without it, an injected script could exfiltrate a decrypted file to anywhere.
 *  - `worker-src 'self' blob:` — the crypto worker is bundled and loaded from a blob URL by Vite.
 *  - no `unsafe-eval`, no `unsafe-inline` for scripts. A vault console is exactly the page where an
 *    XSS turns into "attacker reads the master key out of the worker".
 */
export function consoleCsp(usesGoogleDrive: boolean): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    `connect-src 'self'${usesGoogleDrive ? " https://www.googleapis.com" : ""}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export interface StaticOptions {
  root: string;
  /** Path of the request, already parsed. Parsing it a second time is a second chance to get it wrong. */
  pathname: string;
  csp: string;
  behindTls: boolean;
}

/**
 * Serve a file, or the SPA shell for unknown paths.
 *
 * Returns true when it handled the request. API routes are checked first by the caller, so a
 * request reaching here is either an asset or a client-side route.
 */
export async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  options: StaticOptions,
): Promise<boolean> {
  if (req.method !== "GET" && req.method !== "HEAD") return false;

  const root = resolve(options.root);

  // Path traversal defence. `normalize` collapses `..`, and the resolved path is then required to
  // still sit under the root — belt and braces, because a single missed case here serves arbitrary
  // files off the host.
  const candidate = resolve(join(root, normalize(options.pathname)));
  if (candidate !== root && !candidate.startsWith(root + sep)) {
    res.statusCode = 403;
    res.end("forbidden");
    return true;
  }

  const target = await resolveTarget(candidate, root);
  if (!target) return false;

  const isShell = target.endsWith(`${sep}index.html`);
  res.setHeader("content-type", MIME[extname(target)] ?? "application/octet-stream");
  res.setHeader("content-security-policy", options.csp);
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-frame-options", "DENY");
  // Vite fingerprints asset filenames, so they are immutable; the shell must never be cached or a
  // deploy leaves users on the old bundle indefinitely.
  res.setHeader(
    "cache-control",
    isShell ? "no-store" : "public, max-age=31536000, immutable",
  );
  if (options.behindTls) {
    res.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains");
  }

  res.statusCode = 200;
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  // Not `pipe`: it leaves the file open when the visitor goes away in the middle, so every closed tab cost a
  // file descriptor for good, and the read error it does not listen for ended the process once they ran out.
  pipeline(createReadStream(target), res, () => {});
  return true;
}

async function resolveTarget(candidate: string, root: string): Promise<string | null> {
  try {
    const info = await stat(candidate);
    if (info.isFile()) return candidate;
    if (info.isDirectory()) {
      const index = join(candidate, "index.html");
      if ((await stat(index)).isFile()) return index;
    }
  } catch {
    // Fall through to the SPA shell.
  }

  // Client-side routing: anything unmatched that is not obviously an asset gets the shell, so a
  // deep link still boots the app. A missing *asset* must 404 rather than silently returning HTML,
  // which is how "unexpected token <" bugs happen.
  if (extname(candidate)) return null;
  try {
    const shell = join(root, "index.html");
    if ((await stat(shell)).isFile()) return shell;
  } catch {
    return null;
  }
  return null;
}
