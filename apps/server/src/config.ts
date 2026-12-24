/**
 * Settings, read once at start-up.
 *
 * Everything is checked here, all problems are reported together, and the process does not start with
 * settings that cannot work. The alternative is a server that looks fine and refuses every passkey, or lets
 * everybody share one rate limit, and says nothing about it until someone goes looking.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Config {
  port: number;
  /** SQLite file, or `:memory:`. */
  db: string;
  /** The built web console, or an empty string to serve the API only. */
  staticDir: string;
  /** Where the console is served from. The first one is the main one. */
  origins: string[];
  /** WebAuthn relying-party id: the host name passkeys are bound to. */
  rpId: string;
  behindTls: boolean;
  /** Reverse proxies in front of this server that add to `X-Forwarded-For`. 0 means the header is ignored. */
  trustedProxies: number;
  registration: "open" | "closed";
  /** Offered to the console, which offers Google Drive only when there is one. */
  googleClientId: string | null;
  /** Bearer token for /v1/metrics. Without one there is no such endpoint. */
  metricsToken: string | null;
  /** Seals the two-factor secrets in the database, so that a stolen copy of it cannot make codes. */
  secretKey: string | null;
  /** Things that work but are probably not what was meant. */
  warnings: string[];
}

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`These settings do not work:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

const isLocal = (host: string): boolean => host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");

export function readConfig(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];
  const warnings: string[] = [];
  /** Compose passes an unset variable as an empty string, so empty means "not set". */
  const value = (name: string): string | null => env[name]?.trim() || null;

  const oneOf = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
    const given = value(name);
    if (given === null) return fallback;
    if ((allowed as readonly string[]).includes(given)) return given as T;
    problems.push(`${name} is "${given}". It has to be one of: ${allowed.join(", ")}.`);
    return fallback;
  };
  const wholeNumber = (name: string, min: number, max: number, fallback: number): number => {
    const given = value(name);
    if (given === null) return fallback;
    const number = Number(given);
    if (Number.isInteger(number) && number >= min && number <= max) return number;
    problems.push(`${name} is "${given}". It has to be a whole number from ${min} to ${max}.`);
    return fallback;
  };

  const origins: string[] = [];
  const hosts: string[] = [];
  for (const given of (value("OBSCURA_ORIGIN") ?? "http://localhost:5173").split(",")) {
    const text = given.trim();
    if (!text) continue;
    let url: URL | null = null;
    try {
      url = new URL(text);
    } catch {
      // Reported below.
    }
    // `*` lands here too. On an API that takes bearer tokens it would let any site make signed-in calls.
    if (!url || !/^https?:$/.test(url.protocol) || url.pathname !== "/" || url.search || url.hash || url.username) {
      problems.push(`OBSCURA_ORIGIN has "${text}". It has to be the address of the console and nothing after it, such as https://vault.example.com.`);
      continue;
    }
    origins.push(url.origin);
    hosts.push(url.hostname);
  }
  if (origins.length === 0 && problems.length === 0) problems.push("OBSCURA_ORIGIN names no address.");

  // Derived when it is not given, because the two have to agree and one of them already says it.
  const rpId = value("OBSCURA_RP_ID") ?? hosts[0] ?? "localhost";
  for (const [i, host] of hosts.entries()) {
    if (host === rpId || host.endsWith(`.${rpId}`)) continue;
    problems.push(
      `OBSCURA_RP_ID is "${rpId}", but OBSCURA_ORIGIN has ${origins[i]}. Passkeys would never work there. ` +
        `Leave OBSCURA_RP_ID empty, or set it to a domain that all addresses share.`,
    );
  }

  const behindTls = oneOf("OBSCURA_BEHIND_TLS", ["0", "1"] as const, "0") === "1";
  const trustedProxies = wholeNumber("OBSCURA_TRUST_PROXY", 0, 10, 0);
  for (const [i, origin] of origins.entries()) {
    if (behindTls && origin.startsWith("http:") && !isLocal(hosts[i] as string)) {
      problems.push(`OBSCURA_BEHIND_TLS is 1, but OBSCURA_ORIGIN has ${origin}. Behind TLS the address starts with https.`);
    }
    if (origin.startsWith("http:") && !isLocal(hosts[i] as string)) {
      warnings.push(`${origin} is not encrypted. Browsers only allow the encryption the console needs on https or localhost.`);
    }
  }
  if (behindTls && trustedProxies === 0) {
    warnings.push(
      "OBSCURA_BEHIND_TLS is 1 and OBSCURA_TRUST_PROXY is 0: every visitor seems to come from the proxy's address and shares one rate limit.",
    );
  }

  const db = value("OBSCURA_DB") ?? ":memory:";
  if (value("OBSCURA_DB") === null) warnings.push("OBSCURA_DB is not set. Accounts are kept in memory and are gone when this process ends.");

  const staticDir = value("OBSCURA_STATIC_DIR") ?? "";
  if (staticDir && !existsSync(join(staticDir, "index.html"))) {
    problems.push(`OBSCURA_STATIC_DIR is "${staticDir}", but there is no index.html in it. Build the console first: npm run build.`);
  }

  const googleClientId = value("OBSCURA_GOOGLE_CLIENT_ID");
  if (googleClientId && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(googleClientId)) {
    problems.push(`OBSCURA_GOOGLE_CLIENT_ID is "${googleClientId}". A client id ends in .apps.googleusercontent.com.`);
  }

  const secretKey = value("OBSCURA_SECRET_KEY");
  if (secretKey && secretKey.length < 32) {
    problems.push("OBSCURA_SECRET_KEY is shorter than 32 characters. Make one with: openssl rand -base64 32");
  }

  const config: Config = {
    port: wholeNumber("PORT", 0, 65535, 8787),
    db,
    staticDir,
    origins,
    rpId,
    behindTls,
    trustedProxies,
    registration: oneOf("OBSCURA_REGISTRATION", ["open", "closed"] as const, "open"),
    googleClientId,
    metricsToken: value("OBSCURA_METRICS_TOKEN"),
    secretKey,
    warnings,
  };
  oneOf<LogLevel>("OBSCURA_LOG_LEVEL", ["debug", "info", "warn", "error"], "info"); // read by observability.ts
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
