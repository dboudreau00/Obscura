/**
 * Google OAuth 2.0 for a public client, using PKCE.
 *
 * This replaces "paste an access token into a text box", which was fine for a scaffold and is not a
 * product. It lives in `crypto-core` rather than the web app because the Android side needs the
 * same flow and the same scope discipline, and because the interesting parts — challenge
 * derivation, state validation, refresh handling — are pure and worth testing once.
 *
 * ## Why PKCE and no client secret
 *
 * The console is a **public client**: its code is downloaded by every user. A client secret shipped
 * to a browser is not a secret, and Google's own guidance for browser and mobile apps is the
 * authorization-code flow with PKCE and no secret. The code verifier is generated per attempt, kept
 * only in memory, and proves that the app redeeming the code is the one that started the flow.
 *
 * ## Scope discipline
 *
 * `drive.file` and `photospicker.mediaitems.readonly` only. Both are non-restricted, so shipping
 * does not trigger Google's annual third-party CASA security assessment. `drive` and
 * `drive.readonly` do, and would also grant far more than this app has any business holding.
 * Widening the scope list here is a policy decision, not a convenience — see docs/RESEARCH.md §1.2.
 */

import { toB64u } from "./encoding.ts";
import { ObscuraError } from "./errors.ts";
import { randomBytes } from "./kdf.ts";

export const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

/** Files this app creates, plus files the user hands it via the Picker. Never widen. */
export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const PHOTOS_PICKER_SCOPE_URL =
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly";

export interface PkceChallenge {
  verifier: string;
  challenge: string;
  method: "S256";
}

/**
 * Generate a PKCE verifier and its S256 challenge.
 *
 * 96 random bytes → 128 base64url characters, the maximum RFC 7636 allows. The RFC's floor is 43
 * characters; taking the ceiling costs nothing and removes any argument about entropy.
 */
export async function createPkceChallenge(): Promise<PkceChallenge> {
  const verifier = toB64u(randomBytes(96));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: toB64u(new Uint8Array(digest)), method: "S256" };
}

export interface AuthorizeOptions {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  challenge: PkceChallenge;
  state: string;
  /** Pre-fill the account chooser. Not a security control — the user can still pick another. */
  loginHint?: string;
}

/**
 * Build the authorization URL.
 *
 * `access_type=offline` + `prompt=consent` is what actually yields a refresh token. Without them
 * Google returns an access token that expires in an hour and the user is sent back to the consent
 * screen mid-import — which, for a job that runs for hours, is the difference between working and
 * not.
 */
export function buildAuthorizationUrl(options: AuthorizeOptions): string {
  const params = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: "code",
    scope: options.scopes.join(" "),
    code_challenge: options.challenge.challenge,
    code_challenge_method: options.challenge.method,
    state: options.state,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
  });
  if (options.loginHint) params.set("login_hint", options.loginHint);
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

export function createState(): string {
  return toB64u(randomBytes(24));
}

export interface TokenSet {
  accessToken: string;
  /** Absent when Google declines to issue one — the caller must handle re-consent. */
  refreshToken?: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  scopes: string[];
}

export interface TokenExchangeOptions {
  clientId: string;
  redirectUri: string;
  code: string;
  verifier: string;
  fetchImpl?: typeof fetch;
  /** Injected in tests so expiry maths is deterministic. */
  now?: number;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

/**
 * Parse the redirect and exchange the code for tokens.
 *
 * The `state` check is the CSRF defence for this flow and is not optional: without it, an attacker
 * can deliver their own authorization code to the app and have the victim's vault silently
 * connected to the attacker's Drive account.
 */
export async function completeAuthorization(
  callbackUrl: string,
  expectedState: string,
  options: TokenExchangeOptions,
): Promise<TokenSet> {
  const url = new URL(callbackUrl);
  const params = url.searchParams.size > 0 ? url.searchParams : new URLSearchParams(url.hash.slice(1));

  const error = params.get("error");
  if (error) {
    throw new ObscuraError(
      error === "access_denied"
        ? "Google sign-in was cancelled."
        : `Google refused the sign-in: ${error}`,
    );
  }

  const state = params.get("state");
  if (!state || state !== expectedState) {
    throw new ObscuraError("OAuth state did not match — the sign-in was not started by this tab");
  }

  const code = params.get("code");
  if (!code) throw new ObscuraError("Google did not return an authorization code");

  return exchangeCode({ ...options, code });
}

export async function exchangeCode(options: TokenExchangeOptions): Promise<TokenSet> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: options.clientId,
      redirect_uri: options.redirectUri,
      grant_type: "authorization_code",
      code: options.code,
      code_verifier: options.verifier,
    }).toString(),
  });

  const payload = (await response.json()) as TokenResponse;
  if (!response.ok || !payload.access_token) {
    throw new ObscuraError(
      `Google token exchange failed: ${payload.error_description ?? payload.error ?? response.status}`,
    );
  }
  return toTokenSet(payload, options.now ?? Date.now());
}

export interface RefreshOptions {
  clientId: string;
  refreshToken: string;
  fetchImpl?: typeof fetch;
  now?: number;
}

/**
 * Trade a refresh token for a new access token.
 *
 * Google does not return a new refresh token here, so the caller keeps the one it has. Overwriting
 * it with `undefined` is the classic bug: everything works until the first refresh, then the app
 * silently loses long-lived access and starts demanding consent on every launch.
 */
export async function refreshAccessToken(options: RefreshOptions): Promise<TokenSet> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: options.clientId,
      grant_type: "refresh_token",
      refresh_token: options.refreshToken,
    }).toString(),
  });

  const payload = (await response.json()) as TokenResponse;
  if (!response.ok || !payload.access_token) {
    throw new ObscuraError(
      payload.error === "invalid_grant"
        ? "Google access was revoked or expired — sign in again to reconnect."
        : `Google token refresh failed: ${payload.error_description ?? payload.error ?? response.status}`,
    );
  }
  const refreshed = toTokenSet(payload, options.now ?? Date.now());
  return { ...refreshed, refreshToken: payload.refresh_token ?? options.refreshToken };
}

function toTokenSet(payload: TokenResponse, now: number): TokenSet {
  return {
    accessToken: payload.access_token as string,
    ...(payload.refresh_token ? { refreshToken: payload.refresh_token } : {}),
    // 30-second safety margin: a token that expires while a request is in flight surfaces as an
    // unexplained 401 rather than as "time to refresh".
    expiresAt: now + Math.max(0, (payload.expires_in ?? 3600) * 1000 - 30_000),
    scopes: (payload.scope ?? "").split(" ").filter(Boolean),
  };
}

/** Best-effort revocation, for a "disconnect Google" button. */
export async function revokeToken(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await fetchImpl(`${GOOGLE_REVOKE_ENDPOINT}?token=${encodeURIComponent(token)}`, {
    method: "POST",
  });
}

/**
 * Keeps a token set fresh, refreshing just before expiry.
 *
 * Deliberately holds tokens in memory only. A Google access token in `localStorage` is readable by
 * any injected script and survives the tab; keeping it in a closure means closing the tab ends the
 * grant's usefulness. The refresh token is the one thing worth persisting, and that decision is the
 * caller's — see `GoogleSession.onPersist`.
 */
export class GoogleSession {
  private tokens: TokenSet | null = null;
  private readonly clientId: string;
  private readonly fetchImpl: typeof fetch;
  private inflight: Promise<string> | null = null;

  /** Called whenever the refresh token changes, so a caller may persist it if it chooses to. */
  onPersist: ((refreshToken: string | undefined) => void) | null = null;

  constructor(clientId: string, fetchImpl: typeof fetch = fetch) {
    this.clientId = clientId;
    this.fetchImpl = fetchImpl;
  }

  get connected(): boolean {
    return this.tokens !== null;
  }

  get grantedScopes(): string[] {
    return this.tokens?.scopes ?? [];
  }

  adopt(tokens: TokenSet): void {
    this.tokens = tokens;
    this.onPersist?.(tokens.refreshToken);
  }

  /** Restore from a persisted refresh token. The access token is fetched on first use. */
  resume(refreshToken: string): void {
    this.tokens = { accessToken: "", refreshToken, expiresAt: 0, scopes: [] };
  }

  disconnect(): void {
    this.tokens = null;
    this.onPersist?.(undefined);
  }

  /**
   * A valid access token, refreshing if needed.
   *
   * Concurrent callers share one refresh. Without that, a burst of uploads at expiry fires a dozen
   * simultaneous refreshes, and Google rate-limits the account rather than the request.
   */
  async accessToken(now = Date.now()): Promise<string> {
    const tokens = this.tokens;
    if (!tokens) throw new ObscuraError("Google is not connected");
    if (tokens.accessToken && now < tokens.expiresAt) return tokens.accessToken;

    if (!tokens.refreshToken) {
      throw new ObscuraError("Google access expired and there is no refresh token — sign in again");
    }
    this.inflight ??= (async () => {
      try {
        const refreshed = await refreshAccessToken({
          clientId: this.clientId,
          refreshToken: tokens.refreshToken as string,
          fetchImpl: this.fetchImpl,
          now,
        });
        this.tokens = refreshed;
        this.onPersist?.(refreshed.refreshToken);
        return refreshed.accessToken;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}
