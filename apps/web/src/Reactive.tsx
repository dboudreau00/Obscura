/**
 * The Reactive UI: panels that come in one after another, a light on their edge that follows the pointer, and ripples
 * under it. A switch, off by default, and off means none of that.
 *
 * What it looks like is in reactive.css. Here is what a stylesheet cannot do. None of it knows anything about the vault,
 * except the meter, which gets the password that is being typed and gives back a number.
 */

import { useCallback, useEffect, useState, type PointerEvent } from "react";

import { measureStrength } from "./strength.ts";
import "./reactive.css";

const STORAGE_KEY = "obscura.ui.reactive";

/** Read before the first picture is drawn, so that nothing changes its mind in front of somebody. */
export function useReactiveUI(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) === "1";
    } catch {
      // A browser that stores nothing. The switch works for as long as the page is there.
      return false;
    }
  });

  useEffect(() => {
    // On <html>, for what is not inside of the page: messages, dialogs, the first screen.
    document.documentElement.setAttribute("data-ui", on ? "reactive" : "classic");
    try {
      localStorage.setItem(STORAGE_KEY, on ? "1" : "0");
    } catch {
      /* see above */
    }
  }, [on]);

  return [on, setOn];
}

export function ReactiveToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button type="button" className="switch" role="switch" aria-checked={on} onClick={() => onChange(!on)}>
      Reactive UI
      <span className="state" aria-hidden>
        {on ? "On" : "Off"}
      </span>
      <span className="track" aria-hidden />
    </button>
  );
}

const stillness = window.matchMedia("(prefers-reduced-motion: reduce)");

/**
 * What the pointer does to the page, for one element that everything is in. The nodes and numbers it leaves are not
 * React's business: nothing else reads them, and going through its state would draw a whole page for every move.
 */
export function useReactivePointer(on: boolean): {
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove?: (event: PointerEvent<HTMLElement>) => void;
} {
  const onPointerDown = useCallback((event: PointerEvent<HTMLElement>) => {
    const button = (event.target as Element).closest<HTMLElement>("button, .filebutton");
    if (!button || button.matches(":disabled, .icon, .dir") || stillness.matches) return;
    const box = button.getBoundingClientRect();
    const reach = Math.hypot(box.width, box.height);
    const spot = document.createElement("i");
    spot.className = "ripple";
    spot.setAttribute("aria-hidden", "true");
    Object.assign(spot.style, {
      width: `${2 * reach}px`,
      height: `${2 * reach}px`,
      left: `${event.clientX - box.left - reach}px`,
      top: `${event.clientY - box.top - reach}px`,
    });
    button.append(spot);
    window.setTimeout(() => spot.remove(), 560);
  }, []);

  const onPointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const panel = (event.target as Element).closest<HTMLElement>(".panel");
    if (!panel || stillness.matches) return;
    panel.style.setProperty("--x", `${Math.round(event.clientX - panel.getBoundingClientRect().left)}px`);
  }, []);

  return on ? { onPointerDown, onPointerMove } : {};
}

/**
 * How hard a password would be to guess, while it is being typed. The bar is for the eye only: read out with every
 * letter it would be in the way.
 */
export function StrengthMeter({ value }: { value: string }) {
  const { score, label, color } = measureStrength(value);
  return (
    <div className="strength">
      <div className="track" aria-hidden>
        <div style={{ width: `${score}%`, backgroundColor: color }} />
      </div>
      <span>{label}</span>
      <span className="score" style={{ color }}>
        {score}
      </span>
    </div>
  );
}
