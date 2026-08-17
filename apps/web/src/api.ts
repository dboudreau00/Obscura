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

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  // A 401 on an authenticated call means the short-lived access token expired; rotate once and
  // retry before bothering the user.
  if (response.status === 401 && session?.refreshToken) {
    const refreshed = await fetch(`${BASE}/v1/auth/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: session.refreshToken }),
    });
    if (refreshed.ok) {
      const next = (await refreshed.json()) as Session;
      setSession({ ...next, mfaRequired: session.mfaRequired });
      return request<T>(method, path, body);
    }
    setSession(null);
  }

  const text = await response.text();
  const payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!response.ok) throw new Error(String(payload.error ?? `request failed (${response.status})`));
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
