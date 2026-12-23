/**
 * Signing in with Google, for a vault in Google Drive.
 *
 * A window goes to Google, and comes back to our own `oauth.html` with an access token behind the `#`, which browsers
 * do not send to any server. Google documents this for pages in a browser, and discourages it at the same time: a
 * token in the address of a page can leak. That page is our own, runs one script, and takes the token out of the
 * address before anything else.
 *
 * What Google recommends instead does not fit here. It needs Google's script in the page, and a page where people type
 * the password of their vault is no place for somebody else's code. It also needs a server that holds a secret and
 * gets to see tokens for people's Drives, and ours is not to hold anything of that kind. If Google ever ends this
 * way, this file is what has to change.
 *
 * The token is for `drive.file` and nothing more: files that Obscura has made. It lives in memory, for an hour.
 */

const ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const SCOPE = "https://www.googleapis.com/auth/drive.file";

/** Where `oauth.html` puts what Google said. Pages of other sites cannot write to it. */
export const CHANNEL = "obscura.google";

/** What the sign-in ended with, in words for the person who tried. */
export class GoogleError extends Error {}

let token: { value: string; until: number } | null = null;

/** The token of this visit, if there is one that will last for a while. */
export const googleToken = (): string | null => (token && token.until > Date.now() + 60_000 ? token.value : null);

export interface GoogleSignIn {
  token: Promise<string>;
  cancel: () => void;
}

/**
 * Open Google's window. Has to be called right from a click, or the browser takes it for an advertisement.
 *
 * Nothing here watches whether the window was closed: Google's pages cut the tie to the page that opened them, and
 * then a window that is open looks closed. Whoever closes it can press Cancel or start again.
 */
export function signInWithGoogle(clientId: string, options: { otherAccount?: boolean } = {}): GoogleSignIn {
  // Ties the answer to this attempt. Without it, a link to `oauth.html` could slip somebody else's token in, and the
  // vault would end up in a stranger's Drive.
  const state = crypto.randomUUID();
  const url = `${ENDPOINT}?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: new URL("/oauth.html", window.location.href).href,
    response_type: "token",
    scope: SCOPE,
    state,
    ...(options.otherAccount ? { prompt: "select_account" } : {}),
  })}`;

  const channel = new BroadcastChannel(CHANNEL);
  let cancel = () => {};
  const answered = new Promise<string>((resolve, reject) => {
    cancel = () => reject(new GoogleError("The sign-in with Google was cancelled."));
    channel.onmessage = ({ data }: MessageEvent<Record<string, string>>) => {
      if (data.state !== state) return;
      if (data.error) {
        reject(new GoogleError(data.error === "access_denied" ? "Google was not allowed to let Obscura in. Nothing was changed." : `Google did not agree (${data.error}).`));
      } else if (!data.access_token) {
        reject(new GoogleError("Google sent no answer that Obscura understands. Try again."));
      } else if (data.scope !== undefined && !data.scope.split(" ").includes(SCOPE)) {
        // People can untick it on Google's page.
        reject(new GoogleError("Obscura may not store files in this Google Drive. Sign in again and leave the box for that ticked."));
      } else {
        token = { value: data.access_token, until: Date.now() + Number(data.expires_in ?? 3600) * 1000 };
        resolve(token.value);
      }
    };
  }).finally(() => channel.close());

  if (!window.open(url, "obscura-google", "popup,width=520,height=680")) {
    cancel();
    answered.catch(() => {});
    return {
      token: Promise.reject(new GoogleError("The browser has blocked the window for signing in. Allow it for this page and try again.")),
      cancel,
    };
  }
  return { token: answered, cancel };
}

/** Forget the token. Google keeps the consent until somebody takes it back there. */
export function forgetGoogle(): void {
  token = null;
}
