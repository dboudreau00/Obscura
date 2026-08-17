/**
 * Transient messages.
 *
 * The status bar at the bottom is a *state* line — what the app is doing right now.
 * Toasts are *events* — what just happened, including the ones you want to undo. The
 * two were the same thing before, which meant "Moved holiday.jpg to the trash" was
 * overwritten by "Ready" a second later, taking the undo with it.
 *
 * Anything with an action stays until it is dismissed. Anything without one leaves on
 * its own, more slowly if it is bad news.
 */

import { useCallback, useRef, useState } from "react";

export type ToastTone = "info" | "good" | "bad";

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
      setToasts((current) => [...current.slice(-3), { id, message, tone, action }]);
      if (!action) {
        const life = tone === "bad" ? 7000 : 3800;
        timers.current.set(id, window.setTimeout(() => dismiss(id), life));
      }
      return id;
    },
    [dismiss],
  );

  return { toasts, notify, dismiss };
}

export function Toasts({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: number) => void }) {
  if (toasts.length === 0) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast ${toast.tone}${toast.leaving ? " leaving" : ""}`}
        >
          <span>{toast.message}</span>
          {toast.action && (
            <button
              onClick={() => {
                toast.action?.run();
                onDismiss(toast.id);
              }}
            >
              {toast.action.label}
            </button>
          )}
          <button aria-label="Dismiss" onClick={() => onDismiss(toast.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
