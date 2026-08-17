/**
 * The "i" bubble.
 *
 * This app has a lot to say and most of it is bad news: purging does not erase, a
 * changed password does not re-key, a lost phrase is unrecoverable, the picker
 * throws away GPS. Every one of those is worth saying and none of them is worth
 * printing next to the control forever — four sentences of caveat under every
 * button is how you train someone to read none of it, including the one that
 * mattered.
 *
 * So: the screen states the fact, and the reasoning sits behind a dot the user can
 * ask. The text is not hidden — it is deferred, which is a different thing.
 *
 * Behaviour worth keeping:
 * - click to open, click again or `Escape` to close, click outside to dismiss;
 * - opens on hover after a beat too, because a "?" nobody clicks helps nobody;
 * - flips to the right edge when it would otherwise run off screen;
 * - one open at a time, tracked module-wide, so the page never has two popovers
 *   fighting for the same space.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Notifies whichever bubble is open that another one has taken over. */
const listeners = new Set<(openId: string | null) => void>();
let openId: string | null = null;

function claim(id: string | null) {
  openId = id;
  for (const listener of listeners) listener(id);
}

export interface InfoProps {
  /** Short bold line at the top of the bubble. Optional — some notes need no title. */
  title?: string;
  children: ReactNode;
  /** Accessible label for the trigger, e.g. "about purging revisions". */
  label: string;
}

export function Info({ title, children, label }: InfoProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [flip, setFlip] = useState(false);
  const [above, setAbove] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<number | undefined>(undefined);

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    const listener = (next: string | null) => {
      if (next !== id) setOpen(false);
    };
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (openId === id) openId = null;
    };
  }, [id]);

  useEffect(() => {
    if (open) claim(id);
    else if (openId === id) claim(null);
  }, [open, id]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        close();
        // Return focus to the dot: dismissing with Escape and losing your place in
        // the form is worse than the popover staying open.
        wrapRef.current?.querySelector("button")?.focus();
      }
    };
    const onPointer = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open, close]);

  // Measure before paint, so the bubble never appears in one place and then jumps.
  //
  // Vertical flipping matters as much as horizontal: an info dot near the bottom of a long page
  // opened a popover that ran off the viewport, so the explanation was cut in half — which is worse
  // than not offering it, because the reader knows there was more.
  useLayoutEffect(() => {
    if (!open || !popRef.current) return;
    const box = popRef.current.getBoundingClientRect();
    setFlip(box.right > window.innerWidth - 12);
    const trigger = wrapRef.current?.getBoundingClientRect();
    setAbove(box.bottom > window.innerHeight - 12 && (trigger?.top ?? 0) > box.height + 24);
  }, [open]);

  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);

  return (
    <span
      className="info"
      ref={wrapRef}
      onPointerEnter={(event) => {
        // Touch fires pointerenter on tap; opening on hover there would race the
        // click handler and close it again immediately.
        if (event.pointerType !== "mouse") return;
        hoverTimer.current = window.setTimeout(() => setOpen(true), 380);
      }}
      onPointerLeave={() => window.clearTimeout(hoverTimer.current)}
    >
      <button
        type="button"
        className="info-dot"
        aria-expanded={open}
        aria-label={open ? `Hide details ${label}` : `Show details ${label}`}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((current) => !current);
        }}
      >
        i
      </button>
      {open && (
        <div
          className={`info-pop${flip ? " flip-left" : ""}${above ? " flip-up" : ""}`}
          ref={popRef}
          role="note"
        >
          {title && <h4>{title}</h4>}
          {children}
        </div>
      )}
    </span>
  );
}
