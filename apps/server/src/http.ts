/** What a request says about itself, and how a handler refuses one. */

import { isIP } from "node:net";

/** A refusal with a status the caller can act on. Everything else that is thrown becomes a 500. */
export class HttpError extends Error {
  readonly status: number;
  /** Sent as `Retry-After`, in seconds. */
  readonly retryAfter: number | undefined;
  constructor(status: number, message: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/** IPv4 addresses arrive as `::ffff:203.0.113.7` on a socket that listens on both protocols. */
export function plainAddress(address: string): string {
  const bare = address.trim().replace(/%.*$/, ""); // a zone such as fe80::1%eth0
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare);
  return mapped?.[1] ?? bare;
}

/**
 * The client's address according to `X-Forwarded-For`, or null.
 *
 * Every proxy appends the address it saw, so with n trusted proxies the n-th entry from the end is the one
 * the outermost of them vouches for. Anything before that was sent by the client and says whatever the
 * client wants it to say: reading the first entry let anyone have a fresh rate limit per request.
 */
export function forwardedAddress(header: string | string[] | undefined, trustedProxies: number): string | null {
  if (!header || trustedProxies < 1) return null;
  const hops = (Array.isArray(header) ? header.join(",") : header).split(",");
  const address = plainAddress(hops[hops.length - trustedProxies] ?? "");
  return isIP(address) ? address : null;
}

/** The eight groups of an IPv6 address, with `::` written out. */
function groupsOf(address: string): string[] {
  const [head = "", tail] = address.split("::");
  const before = head.split(":").filter(Boolean);
  if (tail === undefined) return before;
  const after = tail.split(":").filter(Boolean);
  return [...before, ...Array<string>(Math.max(0, 8 - before.length - after.length)).fill("0"), ...after];
}

/**
 * What counts as one address for rate limiting. A home or a server gets a whole /64 of IPv6 and can use a
 * different address of it for every request.
 */
export function addressBucket(address: string): string {
  if (isIP(address) !== 6) return address;
  return `${groupsOf(address).slice(0, 4).join(":")}::/64`;
}

/**
 * Reduce an address to a /24 (IPv4) or /48 (IPv6) before it is stored: enough to notice another country in
 * the account's activity, not enough to be a record of where someone was.
 */
export function coarseAddress(address: string | undefined): string | null {
  if (!address) return null;
  const plain = plainAddress(address);
  // The same machine, or a proxy on it that nobody has told this server about.
  if (plain === "::1" || /^127\./.test(plain)) return "localhost";
  if (isIP(plain) === 4) return `${plain.split(".").slice(0, 3).join(".")}.0/24`;
  if (isIP(plain) === 6) return `${groupsOf(plain).slice(0, 3).join(":")}::/48`;
  return null;
}

/**
 * "Firefox on Windows", for the list of sessions. The full header would be a fingerprint, and all this has
 * to do is let someone tell their own two computers apart.
 */
export function describeAgent(header: string | undefined): string | null {
  if (!header) return null;
  // Order matters: Edge calls itself Chrome, and everything calls itself Safari.
  const browser = [["Edg", "Edge"], ["OPR", "Opera"], ["Firefox", "Firefox"], ["Chrome", "Chrome"], ["Safari", "Safari"]].find(
    ([token]) => header.includes(`${token}/`),
  )?.[1];
  const system = [["Android", "Android"], ["iPhone", "iPhone"], ["iPad", "iPad"], ["Windows", "Windows"], ["Mac OS X", "macOS"], ["Linux", "Linux"]].find(
    ([token]) => header.includes(token as string),
  )?.[1];
  if (!browser && !system) return null;
  return [browser ?? "A browser", system].filter(Boolean).join(" on ");
}
