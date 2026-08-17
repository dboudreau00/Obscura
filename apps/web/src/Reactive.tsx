/**
 * Reactive UI — the toggle and the pieces that need JavaScript.
 *
 * Adapted from a Magic Patterns design. Most of the mode is CSS (see reactive.css); what lives here
 * is the handful of behaviours that genuinely cannot be expressed as a stylesheet: a ripple that
 * originates at the pointer, a meter that recomputes as you type, and text that re-runs its
 * entrance animation when its content changes.
 *
 * Nothing in this file touches the vault. It reads no key material, sends nothing to the worker,
 * and holds no secret beyond the passphrase string that the controlled `<input>` already has in
 * React state — the meter is computed from that same value and then discarded. A UI mode that
 * widened the crypto boundary to look nicer would be the worst trade in this repository.
 */

import { useCallback, useEffect, useState, type PointerEvent } from "react";

import { measureStrength } from "./strength.ts";
import "./reactive.css";

const STORAGE_KEY = "obscura.ui.reactive";

/**
 * Whether the Reactive UI is on, persisted across reloads.
 *
 * Read synchronously on first render rather than in an effect, so the page does not paint the
 * classic UI for a frame and then swap — that flash is exactly the kind of thing this mode is
 * supposed to be the opposite of.
 */
export function useReactiveUI(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) === "1";
    } catch {
      // Storage can throw in a partitioned or storage-blocked context. A preference is not worth
      // failing the app over; the mode just does not persist.
      return false;
    }
  });

  useEffect(() => {
    // The attribute goes on <html>, so the mode covers portalled content — toasts, the splash, and
    // the info bubbles — not only what sits inside the app's own root element.
    document.documentElement.setAttribute("data-ui", on ? "reactive" : "classic");
    try {
      localStorage.setItem(STORAGE_KEY, on ? "1" : "0");
    } catch {
      /* preference is not persisted; the mode still applies for this tab */
    }
  }, [on]);

  return [on, setOn];
}

export function ReactiveToggle({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      className="r-toggle"
      aria-pressed={on}
      onClick={() => onChange(!on)}
      title={
        on
          ? "Switch back to the classic interface"
          : "A higher-motion interface: live feedback, press physics, staggered lists"
      }
    >
      <span className="r-toggle-track" aria-hidden="true">
        <span className="r-toggle-knob" />
      </span>
      Reactive UI
    </button>
  );
}

/**
 * Text that re-runs its entrance animation whenever the content changes.
 *
 * Keyed on the content itself, so React remounts the span and the CSS animation restarts. Keying on
 * an index would not work — the animation only re-runs when the element is actually new.
 */
export function Crossfade({ children, on }: { children: string; on: boolean }) {
  if (!on) return <>{children}</>;
  return (
    <span className="r-crossfade" key={children}>
      {children}
    </span>
  );
}

/**
 * A meter that moves while you type.
 *
 * `aria-hidden` on the bar, with the reading exposed once as text: a screen reader announcing a
 * percentage on every keystroke is unusable, and the label carries the same information.
 */
export function StrengthMeter({ value }: { value: string }) {
  const { score, label, color } = measureStrength(value);
  return (
    <div className="r-strength">
      <div className="r-strength-track" aria-hidden="true">
        <div className="r-strength-fill" style={{ width: `${score}%`, backgroundColor: color }} />
      </div>
      <div className="r-strength-row">
        <span className="r-crossfade" key={label}>
          {label}
        </span>
        <span className="r-strength-score" style={{ color }}>
          {score}
        </span>
      </div>
    </div>
  );
}

/**
 * Ripples originating at the pointer, for a whole container of buttons.
 *
 * Delegated from one container rather than wired per button, so every control inside the shell gets
 * it from a single attachment point and no existing `<button>` has to be rewritten.
 *
 * The circle is appended as a DOM node and removed on a timer rather than held in React state. That
 * is a deliberate exception to "let React own the DOM": a ripple is a fire-and-forget decoration
 * with no bearing on application state, and routing it through state would re-render the panel —
 * and every input inside it — on every click. Nothing else reads or writes these nodes, and
 * `overflow: hidden` on the button clips them, so there is nothing to reconcile.
 */
export function useRipple(enabled: boolean): (event: PointerEvent<HTMLElement>) => void {
  return useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (!enabled) return;
      const button = (event.target as HTMLElement).closest("button");
      if (!button || button.disabled) return;
      // Respect the OS preference here too. The stylesheet hides `.r-ripple`, but not creating the
      // node at all is cheaper and means no stray element in the tree.
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

      const rect = button.getBoundingClientRect();
      const diameter = Math.max(rect.width, rect.height) * 2.2;

      const node = document.createElement("span");
      // A dark ripple vanishes on the dark ghost buttons, so it inverts to gold on anything that
      // is not the solid primary.
      node.className = button.classList.contains("primary") ? "r-ripple" : "r-ripple light";
      node.style.left = `${event.clientX - rect.left - diameter / 2}px`;
      node.style.top = `${event.clientY - rect.top - diameter / 2}px`;
      node.style.width = `${diameter}px`;
      node.style.height = `${diameter}px`;
      node.setAttribute("aria-hidden", "true");
      button.appendChild(node);

      // Slightly longer than the 460ms animation, so the node is never pulled mid-fade.
      window.setTimeout(() => node.remove(), 500);
    },
    [enabled],
  );
}
