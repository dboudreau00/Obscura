/**
 * The load screen.
 *
 * There is genuinely something to wait for — the crypto worker spawns, and the Argon2
 * and AES modules parse — so this is not a delay invented to show a logo. It is short
 * (about a second) and it leaves by scaling *through* the viewer rather than fading,
 * which reads as passing the lock rather than dismissing it.
 *
 * The shackle animates down into the body on arrival: the app's first frame shows the
 * vault closing, which is the honest state, and every unlock afterwards is that same
 * mark opening.
 *
 * Somebody who has asked their system for less motion gets the page at once.
 */

import { useEffect, useState } from "react";

import { LockMark } from "./LockMark.tsx";

export const wantsSplash = (): boolean => !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function Splash() {
  const [leaving, setLeaving] = useState(false);

  // Start the exit slightly before the parent unmounts us, so the animation is seen
  // rather than cut. Unmounting mid-animation is the usual reason splash screens
  // look like a flicker.
  useEffect(() => {
    const timer = window.setTimeout(() => setLeaving(true), 640);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div className={leaving ? "splash leaving" : "splash"} aria-hidden>
      <LockMark state="locked" size={96} idPrefix="splash" />
      <div className="splash-word">Obscura</div>
    </div>
  );
}
