/** Lock a vault that nobody is using. */

import { useEffect, useRef } from "react";

const SIGNS_OF_LIFE = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "scroll"] as const;

/**
 * Call `lock` after so many minutes without a sign of life. 0 is never.
 *
 * Work in progress counts as use: locking in the middle of an upload would end it, and nobody has to sit
 * and move the mouse for that. The clock is read instead of counted, because a computer that was asleep for an
 * hour has not been counting.
 */
export function useAutoLock(minutes: number, busy: boolean, lock: () => void): void {
  const last = useRef(Date.now());
  const latest = useRef({ busy, lock });
  latest.current = { busy, lock };

  useEffect(() => {
    const alive = () => {
      last.current = Date.now();
    };
    for (const sign of SIGNS_OF_LIFE) window.addEventListener(sign, alive, { passive: true, capture: true });
    return () => {
      for (const sign of SIGNS_OF_LIFE) window.removeEventListener(sign, alive, { capture: true });
    };
  }, []);

  useEffect(() => {
    last.current = Date.now();
    if (minutes <= 0) return;
    const look = () => {
      if (latest.current.busy) last.current = Date.now();
      if (Date.now() - last.current < minutes * 60_000) return;
      window.clearInterval(timer);
      latest.current.lock();
    };
    const timer = window.setInterval(look, 5_000);
    // At once when somebody comes back to the tab, before they can see what is in it.
    document.addEventListener("visibilitychange", look);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, [minutes]);
}
