/** What the pages of an open vault have in common. */

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

/** What is the same on every page: whose files these are and where, and what somebody should know at the moment. */
export const Surroundings = createContext<{ name: string; where: string; trial: boolean; notices: ReactNode }>({
  name: "",
  where: "",
  trial: false,
  notices: null,
});

/**
 * The top of a page: what it is, whose files these are or something else that belongs beside the title, and below that
 * what the page can do. The notices come after it.
 */
export function PageHead({ title, beside, children }: { title: string; beside?: ReactNode; children?: ReactNode }) {
  const { name, notices } = useContext(Surroundings);
  return (
    <>
      <header className={beside ? "page-head searchable" : "page-head"}>
        {/* On a narrow screen the bar on top has the name already. */}
        <h1 tabIndex={-1} className={title === name ? "own" : undefined}>
          {title}
        </h1>
        {beside ?? <p className="whose">{name}</p>}
        {children}
      </header>
      {notices}
    </>
  );
}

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

/** A page with nothing on it, or nothing yet. */
export const Nothing = ({ children }: { children: ReactNode }) => <div className="panel empty">{children}</div>;

/**
 * For a page whose rows come and go. A row that is gone takes the focus with it, and then a keyboard starts from the top
 * of everything again, so the title of the page takes it over. Without scrolling: somebody may be looking at something
 * further down.
 */
export function useKeptFocus(list: unknown): void {
  useEffect(() => {
    if (document.activeElement === document.body) document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true });
  }, [list]);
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
