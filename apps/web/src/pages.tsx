/** Small things that several pages need. */

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";

export function Problem({ text, onAgain }: { text: string; onAgain: () => void }) {
  return (
    <p className="error" role="alert">
      {text}{" "}
      <button type="button" className="link" onClick={onAgain}>
        Try again
      </button>
    </p>
  );
}

/**
 * For the heading over a list. A row that is gone takes the focus with it, and then a keyboard starts from the top of the
 * page again, so the heading takes it over. Without scrolling: somebody may be looking at something further down.
 */
export function useHeading(list: unknown): RefObject<HTMLHeadingElement | null> {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, [list]);
  return heading;
}

/**
 * Draw a long list a part at a time. The rest follows when its end comes near, by scrolling or with the keyboard: a page
 * with thousands of rows takes seconds to draw, and nobody sees most of them.
 */
export function useMore(length: number, step: number): { shown: number; sentinel: ReactNode } {
  const [shown, setShown] = useState(step);
  const end = useRef<HTMLButtonElement>(null);
  const more = shown < length;

  useEffect(() => {
    const element = end.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => entry?.isIntersecting && setShown((now) => now + step), { rootMargin: "800px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
    // Watched anew after every part: an end that stays in view would not be reported again.
  }, [more, shown, step]);

  return {
    shown,
    sentinel: more && (
      <button type="button" className="link" ref={end} onClick={() => setShown((now) => now + step)}>
        Show more
      </button>
    ),
  };
}
