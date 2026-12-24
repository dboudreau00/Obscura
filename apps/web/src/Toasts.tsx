/**
 * Transient messages: what just happened, including what you want to undo.
 *
 * Bad news with something to do about it stays until it is dismissed. Anything else with an action stays for a
 * while, and what is left leaves on its own soon, more slowly if it is bad news.
 */

import { useCallback, useRef, useState } from "react";

export type ToastTone = "info" | "good" | "bad";

export type Notify = (message: string, tone?: ToastTone, action?: { label: string; run: () => void }) => void;

export interface Toast {
  id: number;
  message: string;
  tone: ToastTone;
  action?: { label: string; run: () => void };
  leaving?: boolean;
}

let nextId = 1;

export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timers = useRef(new Map<number, number>());

  const dismiss = useCallback((id: number) => {
    // Mark, then remove after the exit animation — otherwise the toast vanishes
    // mid-slide and the stack below it snaps upward.
    setToasts((current) => current.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
    window.setTimeout(() => {
      setToasts((current) => current.filter((t) => t.id !== id));
      timers.current.delete(id);
    }, 240);
  }, []);

  const notify = useCallback(
    (message: string, tone: ToastTone = "info", action?: Toast["action"]) => {
      const id = nextId++;
      setToasts((current) => [...current.slice(-2), { id, message, tone, action }]);
      if (action && tone === "bad") return;
      const life = action ? 20_000 : tone === "bad" ? 9000 : 4500;
      timers.current.set(id, window.setTimeout(() => dismiss(id), life));
    },
    [dismiss],
  );

  return { toasts, notify, dismiss };
}

export function Toasts({
  toasts,
  onDismiss,
  besideMenu,
}: {
  toasts: Toast[];
  onDismiss: (id: number) => void;
  /** The menu of an open vault takes a part of the window, and the middle of the rest is somewhere else. */
  besideMenu: boolean;
}) {
  // Always there, also when empty: a screen reader only announces changes in a region it knows already.
  return (
    <div className={besideMenu ? "toasts beside-menu" : "toasts"} role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast ${toast.tone}${toast.leaving ? " leaving" : ""}`}
        >
          <span>{toast.message}</span>
          {toast.action && (
            <button
              type="button"
              onClick={() => {
                toast.action?.run();
                onDismiss(toast.id);
              }}
            >
              {toast.action.label}
            </button>
          )}
          <button type="button" aria-label="Dismiss" onClick={() => onDismiss(toast.id)}>
            <span aria-hidden>×</span>
          </button>
        </div>
      ))}
    </div>
  );
}
