/** The way to Google's window, wherever a page needs it. */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { Dialog } from "./Dialog.tsx";
import { messageOf, type Action } from "./actions.ts";
import { signInWithGoogle, type GoogleSignIn } from "./google.ts";

export interface Google {
  /** Google's window is open, as far as anybody can tell. */
  waiting: boolean;
  /** Resolves with a token, or with null when it did not come to that. The reason, if there is one, is in `action`. */
  signIn: (options?: { otherAccount?: boolean }) => Promise<string | null>;
  cancel: () => void;
  /** For a dialog. Done with a token only, and never busy, so that its button can be pressed once more. */
  action: Action;
}

/**
 * One sign-in, for as many windows as it takes. A window that was closed by accident is opened again with the same
 * button, and it does not matter in which of them somebody signs in at last.
 */
export function useGoogle(clientId: string): Google {
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef<GoogleSignIn | null>(null);
  const succeeded = useRef(false);
  useEffect(() => () => running.current?.cancel(), []);

  const signIn = useCallback<Google["signIn"]>(
    async (options) => {
      setError(null);
      try {
        // The first call is still waiting for the answer, and will go on from there.
        if (running.current) {
          running.current.open();
          return null;
        }
        running.current = signInWithGoogle(clientId, options);
      } catch (failure) {
        setError(messageOf(failure));
        return null;
      }
      setWaiting(true);
      try {
        const token = await running.current.token;
        succeeded.current = token !== null;
        return token;
      } catch (failure) {
        setError(messageOf(failure));
        return null;
      } finally {
        running.current = null;
        setWaiting(false);
      }
    },
    [clientId],
  );

  const run = useCallback(async (task: () => Promise<void>) => {
    succeeded.current = false;
    await task();
    return succeeded.current;
  }, []);
  const clear = useCallback(() => setError(null), []);
  return { waiting, signIn, cancel: () => running.current?.cancel(), action: { run, busy: false, error, clear } };
}

const label = (google: Google, otherwise: string): string => (google.waiting ? "Open the window again" : otherwise);

const WAITING = (
  <span className="hint" role="status">
    Waiting for Google…
  </span>
);

export function GoogleButton({
  google,
  otherAccount = false,
  look,
  children,
  onSignedIn,
}: {
  google: Google;
  otherAccount?: boolean;
  look: "primary" | "plain" | "link";
  children: string;
  onSignedIn: () => void;
}) {
  const go = (
    <button
      type="button"
      className={look === "plain" ? undefined : look}
      onClick={() => void google.signIn({ otherAccount }).then((token) => token && onSignedIn())}
    >
      {label(google, children)}
    </button>
  );
  if (!google.waiting) return go;
  const cancel = (
    <button type="button" className={look === "link" ? "link" : undefined} onClick={google.cancel}>
      Cancel
    </button>
  );
  return look === "link" ? (
    <div className="waiting">
      {WAITING}
      {go}
      {cancel}
    </div>
  ) : (
    <>
      <div className="waiting">{WAITING}</div>
      {cancel}
      {go}
    </>
  );
}

export function GoogleDialog({
  clientId,
  title,
  cancel,
  disabled,
  children,
  onSignedIn,
  onClose,
}: {
  clientId: string;
  title: string;
  cancel?: string;
  disabled?: boolean;
  children: ReactNode;
  onSignedIn: (token: string) => void;
  onClose: () => void;
}) {
  const google = useGoogle(clientId);
  return (
    <Dialog
      title={title}
      confirm={label(google, "Continue with Google")}
      cancel={cancel}
      disabled={disabled}
      action={google.action}
      onConfirm={async () => {
        const token = await google.signIn();
        if (token) onSignedIn(token);
      }}
      onClose={() => {
        google.cancel();
        onClose();
      }}
    >
      {children}
      {google.waiting && WAITING}
    </Dialog>
  );
}
