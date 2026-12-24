import { useCallback, useEffect, useState } from "react";

import { GoogleDialog } from "./GoogleSignIn.tsx";
import { LockedView, type OpenVault } from "./LockedView.tsx";
import { OpenView } from "./OpenView.tsx";
import { RecoveryPhrase } from "./RecoveryPhrase.tsx";
import { ReactiveToggle, useReactiveUI, useRipple } from "./Reactive.tsx";
import { Splash, wantsSplash } from "./Splash.tsx";
import { Toasts, useToasts } from "./Toasts.tsx";
import { api, type ServerConfig } from "./api.ts";
import { useLeaveWarning } from "./jobs.ts";
import type { NewPhrase } from "./protocol.ts";
import { notePhrase } from "./unconfirmedPhrases.ts";
import { vaultClient } from "./vaultClient.ts";
import "./styles.css";

/**
 * Three views, and never two of them at once: the doors, the recovery phrase, and an open vault.
 *
 * What is open is what the worker said it opened. Nothing here keeps a second opinion about it.
 */
export function App() {
  const { toasts, notify, dismiss } = useToasts();
  const [booting, setBooting] = useState(wantsSplash);
  const [vault, setVault] = useState<OpenVault | null>(null);
  /** The vault that was locked last. See {@link LockedViewProps.resume}. */
  const [locked, setLocked] = useState<OpenVault | null>(null);
  const [phrase, setPhrase] = useState<(NewPhrase & { replaces: boolean }) | null>(null);
  /** The optional high-motion interface. Presentation only — it touches no vault state. */
  const [reactive, setReactive] = useReactiveUI();
  /** What the server offers. Null when it did not answer, and then nothing that needs one is on the screen. */
  const [server, setServer] = useState<ServerConfig | null | "asking">("asking");
  const rippleFrom = useRipple(reactive);

  useEffect(() => {
    // The splash covers the worker booting and the first Argon2 module load. Long enough to see
    // the lock seat itself, short enough that nobody waiting on it notices.
    const timer = window.setTimeout(() => setBooting(false), 1150);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    api.config().then(setServer, () => setServer(null));
  }, []);

  // A phrase that is on the screen and nowhere else, or a trial vault, which exists only in this tab.
  const trial = vault ? vault.entry === null : locked !== null && locked.entry === null;
  useLeaveWarning(phrase !== null || trial);

  const showPhrase = useCallback((of: OpenVault, next: NewPhrase, replaces: boolean) => {
    // A trial vault is gone with this tab, and its phrase with it.
    if (of.entry) notePhrase(of.vaultId, "shown");
    setPhrase({ ...next, replaces });
  }, []);

  const open = useCallback((opened: OpenVault) => {
    setLocked(null);
    setVault(opened);
    if (opened.phrase) showPhrase(opened, opened.phrase, false);
    else setPhrase(null);
  }, [showPhrase]);

  // ── Google, in the middle of something ──
  /** Who waits for somebody to sign in again. The work stands still in the worker meanwhile, and goes on by itself. */
  const [asking, setAsking] = useState<Array<(token: string | null) => void>>([]);
  useEffect(() => {
    vaultClient().onTokenNeeded = () => new Promise((answer) => setAsking((others) => [...others, answer]));
  }, []);
  const giveUp = useCallback(() => {
    for (const answer of asking) answer(null);
    setAsking([]);
  }, [asking]);

  const onLocked = useCallback(() => {
    setLocked(vault);
    setVault(null);
    setPhrase(null);
    giveUp();
  }, [vault, giveUp]);

  const known = server === "asking" ? null : server;
  return (
    <>
      {booting && <Splash />}

      {/* Ripples are delegated from the shell, so every button inside gets them from one wiring
          point rather than each one being rewritten. */}
      <div className="shell" onPointerDown={rippleFrom}>
        {!vault && <LockedView reactive={reactive} server={server} resume={locked} notify={notify} onOpen={open} />}
        {vault && phrase && (
          <main className="narrow">
            <RecoveryPhrase
              {...phrase}
              onNotify={notify}
              onDone={() => {
                notePhrase(vault.vaultId, "confirmed");
                setPhrase(null);
              }}
            />
          </main>
        )}
        {vault && (
          // Out of sight and not gone while a phrase is on the screen: an upload that is under way reports to it.
          <div hidden={phrase !== null}>
            <OpenView
              key={vault.place.found.session}
              vault={vault}
              server={known}
              covered={phrase !== null}
              reactive={reactive}
              onReactive={setReactive}
              notify={notify}
              onLocked={onLocked}
              onPhrase={(next) => showPhrase(vault, next, true)}
            />
          </div>
        )}
        {!vault && (
          <footer className="foot">
            <ReactiveToggle on={reactive} onChange={setReactive} />
          </footer>
        )}
      </div>

      {asking.length > 0 && known?.googleClientId && (
        <GoogleDialog
          clientId={known.googleClientId}
          title="Sign in to Google again"
          cancel="Not now"
          onSignedIn={(token) => {
            for (const answer of asking) answer(token);
          }}
          onClose={giveUp}
        >
          <p>Google lets Obscura in for an hour at a time. What was running goes on from where it stopped.</p>
        </GoogleDialog>
      )}

      <Toasts toasts={toasts} onDismiss={dismiss} />
    </>
  );
}
