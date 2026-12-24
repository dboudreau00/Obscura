/** A button with a list of things to do. Arrow keys, Escape and a click elsewhere work the way they do everywhere. */

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { Icon, type IconName } from "./Icon.tsx";

export interface MenuItem {
  label: string;
  icon?: IconName;
  run: () => void;
  danger?: boolean;
  /** The one that is showing at the moment. */
  current?: boolean;
}

export interface MenuProps {
  /** Read out instead of the button's content, which is often only a symbol. */
  label: string;
  children: ReactNode;
  items: MenuItem[];
  className?: string;
  /** Shown below the items. */
  footer?: ReactNode;
}

export function Menu({ label, children, items, className = "icon", footer }: MenuProps) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  // Measured before it is painted. In the last row of a list there is no room below.
  useLayoutEffect(() => {
    if (!open) return setUp(false);
    const box = wrap.current?.querySelector(".menu-list")?.getBoundingClientRect();
    const top = wrap.current?.getBoundingClientRect().top ?? 0;
    if (box) setUp(box.bottom > window.innerHeight - 8 && top > box.height + 8);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const list = wrap.current?.querySelector<HTMLElement>("[role=menu]");
    (list?.querySelector<HTMLElement>("[aria-current]") ?? list?.querySelector<HTMLElement>("[role=menuitem]"))?.focus();
    const onPointer = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);

  const onKey = (event: KeyboardEvent) => {
    const entries = [...(wrap.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = entries.indexOf(document.activeElement as HTMLElement);
    const go = (to: number) => {
      event.preventDefault();
      entries[(to + entries.length) % entries.length]?.focus();
    };
    if (event.key === "ArrowDown") go(at + 1);
    else if (event.key === "ArrowUp") go(at - 1);
    else if (event.key === "Home") go(0);
    else if (event.key === "End") go(entries.length - 1);
    else if (event.key === "Tab") setOpen(false);
    else if (event.key === "Escape") {
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    }
  };

  return (
    <div className={open ? "menu opened" : "menu"} ref={wrap}>
      <button
        ref={button}
        type="button"
        className={className}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        {children}
      </button>
      {open && (
        <div className={up ? "menu-list up" : "menu-list"} onKeyDown={onKey}>
          <div role="menu" aria-label={label}>
            {items.map((item) => (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={item.danger ? "danger" : undefined}
                aria-current={item.current ? "page" : undefined}
                onClick={() => {
                  setOpen(false);
                  // Back to where it was opened from, unless what it does puts the focus somewhere itself.
                  button.current?.focus();
                  item.run();
                }}
              >
                {item.icon && <Icon name={item.icon} />}
                {item.label}
              </button>
            ))}
          </div>
          {footer}
        </div>
      )}
    </div>
  );
}
