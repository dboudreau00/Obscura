/** The way around an open vault: a menu at the side, or a bar on top where there is no room for that. */

import { useEffect, useState, useSyncExternalStore } from "react";

import { Icon, type IconName } from "./Icon.tsx";
import { LockMark, type LockState } from "./LockMark.tsx";
import { Menu } from "./Menu.tsx";
import { ReactiveToggle } from "./Reactive.tsx";
import type { Page } from "./results.ts";

const PAGES: { id: Page; label: string; icon: IconName }[] = [
  { id: "files", label: "Files", icon: "files" },
  { id: "photos", label: "Photos", icon: "photo" },
  { id: "documents", label: "Documents", icon: "file" },
  { id: "trash", label: "Trash", icon: "trash" },
  { id: "import", label: "Import", icon: "import" },
  { id: "security", label: "Security", icon: "security" },
  { id: "check", label: "Check and export", icon: "check" },
  { id: "account", label: "Account", icon: "account" },
];

/** The same width at which styles.css puts the bar on top. */
const narrow = window.matchMedia("(max-width: 899px)");
const onNarrow = (listener: () => void) => {
  narrow.addEventListener("change", listener);
  return () => narrow.removeEventListener("change", listener);
};
const useNarrow = (): boolean => useSyncExternalStore(onNarrow, () => narrow.matches);

export interface RailProps {
  name: string;
  where: string;
  page: Page;
  onPage: (page: Page) => void;
  /** Whether there is a server to have an account on. */
  account: boolean;
  /** Something is being encrypted, decrypted or looked through. */
  working: boolean;
  reactive: boolean;
  onReactive: (on: boolean) => void;
  locking: boolean;
  onLock: () => void;
}

export function Rail({ name, where, page, onPage, account, working, reactive, onReactive, locking, onLock }: RailProps) {
  // Shut for the first picture and open from the next one on, so that the lock is seen to open.
  const [state, setState] = useState<LockState>("locked");
  useEffect(() => setState(working ? "working" : "unlocked"), [working]);
  const pages = PAGES.filter(({ id }) => id !== "account" || account);
  const lock = (
    <button type="button" className="lock" disabled={locking} onClick={onLock}>
      Lock
    </button>
  );

  if (useNarrow()) {
    return (
      <header className="bar">
        <LockMark state={state} size={44} idPrefix="bar" />
        <strong>{name}</strong>
        {lock}
        <Menu
          label="Menu"
          items={pages.map(({ id, label, icon }) => ({ label, icon, current: id === page, run: () => onPage(id) }))}
          footer={
            <>
              <ReactiveToggle on={reactive} onChange={onReactive} />
              <p>{where}</p>
            </>
          }
        >
          <Icon name="menu" />
        </Menu>
      </header>
    );
  }
  return (
    <aside className="rail">
      {/* Only to be seen by whoever comes here with the keyboard, and has ten things in front of the page otherwise. */}
      <button type="button" className="skip" onClick={() => document.querySelector<HTMLElement>("main")?.focus()}>
        Skip the menu
      </button>
      <div className="logo">
        <LockMark state={state} size={84} idPrefix="rail" />
        <div className="wordmark">Obscura</div>
      </div>
      <nav aria-label="Pages">
        {pages.map(({ id, label, icon }) => (
          <button key={id} type="button" data-page={id} aria-current={id === page ? "page" : undefined} onClick={() => onPage(id)}>
            <Icon name={icon} />
            {label}
          </button>
        ))}
      </nav>
      <ReactiveToggle on={reactive} onChange={onReactive} />
      {lock}
    </aside>
  );
}
