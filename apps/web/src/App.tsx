import { useCallback, useEffect, useState } from "react";

import { api, type ServerConfig } from "./api.ts";
import { LockedView, type OpenVault } from "./LockedView.tsx";
import { OpenView } from "./OpenView.tsx";
import { RecoveryPhrase } from "./RecoveryPhrase.tsx";
import { ReactiveToggle, useReactiveUI, useRipple } from "./Reactive.tsx";
import { Splash, wantsSplash } from "./Splash.tsx";
import { Toasts, useToasts } from "./Toasts.tsx";
import { useLeaveWarning } from "./jobs.ts";
import type { NewPhrase } from "./protocol.ts";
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
  /** What the server offers. Null when there is none, and then nothing that needs one is on the screen. */
  const [server, setServer] = useState<ServerConfig | null>(null);
  const rippleFrom = useRipple(reactive);

  useEffect(() => {
    // The splash covers the worker booting and the first Argon2 module load. Long enough to see
    // the lock seat itself, short enough that nobody waiting on it notices.
    const timer = window.setTimeout(() => setBooting(false), 1150);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    api.config().then(setServer, () => {});
  }, []);

  // A phrase that is on the screen and nowhere else, or a trial vault, which exists only in this tab.
  const trial = vault ? vault.entry === null : locked !== null && locked.entry === null;
  useLeaveWarning(phrase !== null || trial);

  const open = useCallback((opened: OpenVault) => {
    setLocked(null);
    setVault(opened);
    setPhrase(opened.phrase ? { ...opened.phrase, replaces: false } : null);
  }, []);
  const onLocked = useCallback(() => {
    setLocked(vault);
    setVault(null);
    setPhrase(null);
  }, [vault]);

  return (
    <>
      {booting && <Splash />}

      {/* Ripples are delegated from the shell, so every button inside gets them from one wiring
          point rather than each one being rewritten. */}
      <div className="shell" onPointerDown={rippleFrom}>
        {!vault && <LockedView reactive={reactive} server={server} resume={locked} notify={notify} onOpen={open} />}
        {vault && phrase && (
          <main className="narrow">
            <RecoveryPhrase {...phrase} onNotify={notify} onDone={() => setPhrase(null)} />
          </main>
        )}
        {vault && !phrase && (
          <OpenView
            key={vault.place.found.session}
            vault={vault}
            server={server}
            reactive={reactive}
            onReactive={setReactive}
            notify={notify}
            onLocked={onLocked}
            onPhrase={(next) => setPhrase({ ...next, replaces: true })}
          />
        )}
        {!vault && (
          <footer className="foot">
            <ReactiveToggle on={reactive} onChange={setReactive} />
          </footer>
        )}
      </div>

      <Toasts toasts={toasts} onDismiss={dismiss} />
    </>
  );
}
