/**
 * Client for the Obscura server.
 *
 * Everything here concerns *account* state — sessions, MFA, opaque key wraps. No vault plaintext and no usable
 * key passes through these calls; the crypto worker owns that entirely.
 */

import { useSyncExternalStore } from "react";

import type { KeyWrap } from "@obscura/crypto-core";

const BASE = import.meta.env.VITE_API_BASE ?? "";
const STORAGE_KEY = "obscura.session";

export interface Session {
  accessToken: string;
  refreshToken: string;
  /** Signed in with the password, and the code is still missing. Hardly anything works until then. */
  mfaRequired: boolean;
}

// ── who is signed in ──────────────────────────────────────────────────────────

const listeners = new Set<() => void>();
let session: Session | null = restored();
/** The server has ended the session, and not the person. They should hear about it. */
let ended = false;

function restored(): Session | null {
  try {
    return JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "null") as Session | null;
  } catch {
    return null;
  }
}

function setSession(next: Session | null): void {
  session = next;
  // sessionStorage rather than localStorage: the token dies with the tab, which suits a tool whose
  // whole premise is minimising how long secrets sit around.
  if (next) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  else sessionStorage.removeItem(STORAGE_KEY);
  for (const listener of listeners) listener();
}

export const useSession = (): Session | null =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => session,
  );

export const wasEnded = (): boolean => ended;

/** True when the account can be used: signed in, with the code where one is needed. */
export const isSignedIn = (): boolean => session !== null && !session.mfaRequired;

// ── requests ──────────────────────────────────────────────────────────────────

/** A refusal from the server. `message` is meant to be shown. */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Addresses where a 401 is about what was typed, not about the session.
 *
 * Renewing the session and asking again there would send one wrong code twice, and once did so until the
 * server had enough of it.
 */
const CHECKS_WHAT_WAS_TYPED = ["/v1/auth/login", "/v1/auth/totp/verify", "/v1/auth/refresh"];

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  try {
    return await fetch(`${BASE}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "The Obscura server could not be reached. Check the connection and try again.");
  }
}

/** The renewal that is under way, if any. A refresh token works once: two at a time would end the session. */
let renewal: Promise<void> | null = null;

async function renewSession(): Promise<void> {
  const old = session;
  if (!old) return;
  const response = await send("POST", "/v1/auth/refresh", { refreshToken: old.refreshToken });
  // Only an answer ends the session. A server that is down for a moment does not.
  if (response.ok) setSession({ ...((await response.json()) as Session), mfaRequired: old.mfaRequired });
  else if (response.status === 401) {
    ended = true;
    setSession(null);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const used = session;
  let response = await send(method, path, body);

  // The short-lived access token has expired. Once: a token that was made a moment ago and is refused as well
  // will not get better.
  if (response.status === 401 && used && !CHECKS_WHAT_WAS_TYPED.includes(path)) {
    if (session === used) await (renewal ??= renewSession().finally(() => (renewal = null)));
    if (session) response = await send(method, path, body);
  }

  const text = await response.text();
  let payload: Record<string, unknown> = {};
  try {
    payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // Not from Obscura: a proxy's error page, usually.
  }
  if (!response.ok) {
    throw new ApiError(response.status, String(payload.error ?? `The server answered with an error (${response.status}).`));
  }
  return payload as T;
}

// ── what the server can do ────────────────────────────────────────────────────

export interface ServerConfig {
  googleClientId: string | null;
  registration: "open" | "closed";
}

export interface Account {
  email: string;
  createdAt: string;
  totpEnabled: boolean;
  backupCodesLeft: number;
}

export interface SessionInfo {
  id: string;
  signedInAt: string;
  lastUsedAt: string;
  clientHint: string | null;
  agent: string | null;
  current: boolean;
}

export interface Activity {
  event: string;
  outcome: "success" | "failure";
  client_hint: string | null;
  created_at: string;
}

const wrapsOf = (vaultId: string): string => `/v1/vaults/${encodeURIComponent(vaultId)}/keywraps`;

export const api = {
  config: () => request<ServerConfig>("GET", "/v1/config"),

  register: (email: string, password: string) => request<unknown>("POST", "/v1/auth/register", { email, password }),

  login: async (email: string, password: string): Promise<{ mfaRequired: boolean }> => {
    const next = await request<Session>("POST", "/v1/auth/login", { email, password });
    ended = false;
    setSession(next);
    return { mfaRequired: next.mfaRequired };
  },

  sendCode: async (code: string): Promise<void> => {
    await request("POST", "/v1/auth/totp/verify", { code });
    if (session) setSession({ ...session, mfaRequired: false });
  },

  /** Signed out here whatever the server says: somebody who presses this wants to leave. */
  logout: async (): Promise<void> => {
    const leaving = request("POST", "/v1/auth/logout", {});
    await leaving.catch(() => {});
    ended = false;
    setSession(null);
  },

  account: () => request<Account>("GET", "/v1/account"),
  changePassword: (current: string, next: string) =>
    request<{ otherSessionsEnded: number }>("POST", "/v1/auth/password", { current, next }),

  startTotp: () => request<{ challengeId: string; secretBase32: string; provisioningUri: string }>("POST", "/v1/auth/totp/enroll", {}),
  confirmTotp: (challengeId: string, code: string) =>
    request<{ backupCodes: string[] }>("POST", "/v1/auth/totp/confirm", { challengeId, code }),
  stopTotp: (code: string) => request<unknown>("POST", "/v1/auth/totp/disable", { code }),
  newBackupCodes: (code: string) => request<{ backupCodes: string[] }>("POST", "/v1/auth/totp/backup-codes", { code }),

  sessions: async () => (await request<{ sessions: SessionInfo[] }>("GET", "/v1/auth/sessions")).sessions,
  endSession: (id: string) => request<unknown>("DELETE", `/v1/auth/sessions/${encodeURIComponent(id)}`),
  endOtherSessions: () => request<{ ended: number }>("DELETE", "/v1/auth/sessions"),
  activity: async () => (await request<{ entries: Activity[] }>("GET", "/v1/account/audit")).entries,

  /** Vaults with a copy of their wrapped keys in the account. */
  copies: async () => (await request<{ vaults: Array<{ vaultId: string; updatedAt: string }> }>("GET", "/v1/vaults")).vaults,
  copyOf: async (vaultId: string) => (await request<{ keyWraps: KeyWrap[] }>("GET", wrapsOf(vaultId))).keyWraps,
  saveCopy: (vaultId: string, keyWraps: KeyWrap[]) => request<unknown>("PUT", wrapsOf(vaultId), { keyWraps }),
  removeCopy: (vaultId: string) => request<unknown>("DELETE", wrapsOf(vaultId)),

  everything: () => request<object>("GET", "/v1/account/export"),
  deleteAccount: async (): Promise<void> => {
    await request("DELETE", "/v1/account", { confirm: "DELETE MY ACCOUNT" });
    setSession(null);
  },
};
