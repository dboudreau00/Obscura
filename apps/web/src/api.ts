/**
 * Client for the Obscura server.
 *
 * Everything here concerns *account* state — sessions, MFA, opaque key wraps, devices. No vault
 * plaintext and no key material passes through these calls; the crypto worker owns that entirely.
 */

const BASE = import.meta.env.VITE_API_BASE ?? "";

export interface Session {
  accessToken: string;
  refreshToken: string;
  mfaRequired?: boolean;
}

let session: Session | null = null;

export function currentSession(): Session | null {
  return session;
}

export function setSession(next: Session | null): void {
  session = next;
  // sessionStorage rather than localStorage: the token dies with the tab, which suits a tool whose
  // whole premise is minimising how long secrets sit around.
  if (next) sessionStorage.setItem("obscura.session", JSON.stringify(next));
  else sessionStorage.removeItem("obscura.session");
}

export function restoreSession(): Session | null {
  const raw = sessionStorage.getItem("obscura.session");
  if (raw) session = JSON.parse(raw) as Session;
  return session;
}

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
  else if (response.status === 401) setSession(null);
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

export const api = {
  health: () => request<{ ok: boolean }>("GET", "/v1/health"),

  register: (email: string, password: string) =>
    request<{ userId: string }>("POST", "/v1/auth/register", { email, password }),

  login: async (email: string, password: string) => {
    const result = await request<Session>("POST", "/v1/auth/login", { email, password });
    setSession(result);
    return result;
  },

  logout: async () => {
    try {
      await request("POST", "/v1/auth/logout");
    } finally {
      setSession(null);
    }
  },

  totpEnroll: () =>
    request<{ challengeId: string; secretBase32: string; provisioningUri: string }>(
      "POST",
      "/v1/auth/totp/enroll",
    ),

  totpConfirm: (challengeId: string, code: string) =>
    request<{ enabled: boolean; backupCodes: string[] }>("POST", "/v1/auth/totp/confirm", {
      challengeId,
      code,
    }),

  totpVerify: (code: string) =>
    request<{ mfaVerified: boolean }>("POST", "/v1/auth/totp/verify", { code }),

  listKeyWraps: (vaultId: string) =>
    request<{ keyWraps: unknown[] }>("GET", `/v1/vaults/${encodeURIComponent(vaultId)}/keywraps`),

  putKeyWrap: (vaultId: string, wrapId: string, wrap: unknown) =>
    request<{ ok: boolean }>(
      "PUT",
      `/v1/vaults/${encodeURIComponent(vaultId)}/keywraps/${encodeURIComponent(wrapId)}`,
      { wrap },
    ),

  deleteKeyWrap: (vaultId: string, wrapId: string) =>
    request<{ ok: boolean }>(
      "DELETE",
      `/v1/vaults/${encodeURIComponent(vaultId)}/keywraps/${encodeURIComponent(wrapId)}`,
    ),

  listDevices: () =>
    request<{ devices: Array<{ id: string; name: string; platform: string | null }> }>(
      "GET",
      "/v1/devices",
    ),

  listCredentials: () =>
    request<{ credentials: Array<{ id: string; label: string; prf_capable: number }> }>(
      "GET",
      "/v1/auth/webauthn/credentials",
    ),
};

// ── WebAuthn helpers ─────────────────────────────────────────────────────────

function b64urlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  // Build on an owned ArrayBuffer: WebAuthn's BufferSource type rejects Uint8Array<ArrayBufferLike>.
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Detect PRF support.
 *
 * A plain passkey proves presence but yields no stable secret, so it can log you in but cannot
 * unlock a vault. The PRF extension is what makes passkey *unlock* possible — feature-detect it and
 * be honest in the UI when it is missing, rather than offering something that will not work.
 */
export function prfSalt(vaultId: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(`obscura/v1/prf/${vaultId}`);
  const out = new Uint8Array(encoded.length);
  out.set(encoded);
  return out;
}

export async function passkeyPrf(
  vaultId: string,
  credentialId?: string,
): Promise<{ prfOutput: ArrayBuffer; credentialId: string } | null> {
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      userVerification: "required",
      ...(credentialId
        ? { allowCredentials: [{ id: b64urlToBytes(credentialId), type: "public-key" as const }] }
        : {}),
      extensions: { prf: { eval: { first: prfSalt(vaultId) } } } as never,
    },
  })) as PublicKeyCredential | null;

  if (!assertion) return null;
  const results = (assertion.getClientExtensionResults() as never as {
    prf?: { results?: { first?: ArrayBuffer } };
  }).prf?.results?.first;

  if (!results) return null; // authenticator does not support PRF
  return { prfOutput: results, credentialId: assertion.id };
}
