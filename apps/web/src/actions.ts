/** One way for everything a person can press to run, to fail, and to say so. */

import { useCallback, useState } from "react";

import { ApiError } from "./api.ts";
import { GoogleError } from "./google.ts";
import { NeverStarted } from "./jobs.ts";
import { PasskeyError } from "./passkeys.ts";
import { VaultError } from "./vaultClient.ts";

/** What to show for an error. Ours are written to be shown; anything else gets a sentence around it. */
export function messageOf(error: unknown): string {
  if ([VaultError, ApiError, PasskeyError, GoogleError].some((ours) => error instanceof ours)) return (error as Error).message;
  if (error instanceof DOMException && error.name === "QuotaExceededError") return "This browser has no room left.";
  return `That did not work${error instanceof Error && error.message ? `: ${error.message}` : "."}`;
}

export const codeOf = (error: unknown): string => (error instanceof VaultError ? error.code : "error");

/** True for what only says that the person has locked the vault or gone to another one. They know. */
export const isGoodbye = (error: unknown): boolean =>
  error instanceof NeverStarted || ["locked", "other-vault"].includes(codeOf(error));

export interface Action {
  /** Resolves to false when it failed. The reason is in `error` by then. */
  run: (task: () => Promise<void>) => Promise<boolean>;
  busy: boolean;
  error: string | null;
  clear: () => void;
}

/** Run one thing at a time. `onError` is for showing the reason somewhere else than next to the button. */
export function useAction(onError?: (message: string, error: unknown) => void): Action {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(
    async (task: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      try {
        await task();
        return true;
      } catch (failure) {
        const message = messageOf(failure);
        setError(message);
        onError?.(message, failure);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [onError],
  );
  return { run, busy, error, clear: useCallback(() => setError(null), []) };
}
