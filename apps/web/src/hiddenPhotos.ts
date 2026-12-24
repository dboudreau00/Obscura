/** Whether photos are hidden from whoever else looks at this screen. Remembered in this browser, for all vaults. */

import { useSyncExternalStore } from "react";

const KEY = "obscura.hide-photos.v1";
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener); // another tab
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function setHidden(hidden: boolean): void {
  if (hidden) localStorage.setItem(KEY, "1");
  else localStorage.removeItem(KEY);
  for (const listener of listeners) listener();
}

export const useHiddenPhotos = (): [boolean, (hidden: boolean) => void] => [
  useSyncExternalStore(subscribe, () => localStorage.getItem(KEY) === "1"),
  setHidden,
];
