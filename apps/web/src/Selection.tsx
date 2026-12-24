/** Picking several files, and the bar with what can be done with them. */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
} from "react";

import { Icon } from "./Icon.tsx";
import { count, formatBytes } from "./format.ts";
import { nameOf } from "./paths.ts";
import type { Found } from "./protocol.ts";

/** Pick one, or let go of it. With `through`, everything from the last one up to this one as they are in that list. */
export type Pick = (item: Found, through?: Found[]) => void;

export interface Selection {
  /** The picked ones, in the order of the list. */
  items: Found[];
  has: (item: Found) => boolean;
  /** The same one for as long as the page is there. */
  pick: Pick;
  /** The whole list. */
  all: () => void;
  clear: () => void;
  /** For the page that has the list on it: Escape lets go of everything. */
  onKeyDown: (event: KeyboardEvent) => void;
}

const NONE: Found[] = [];

/**
 * Of a list in the order in which it is on the screen, and of others that are on the same page and may be in the list
 * as well. What disappears from the page is not picked any more.
 */
export function useSelection(list: Found[], beside: Found[] = NONE): Selection {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const last = useRef<string | null>(null);
  const there = useMemo(() => new Map([...list, ...beside].map((item) => [item.path, item])), [list, beside]);

  useEffect(() => {
    setPicked((now) => ([...now].every((path) => there.has(path)) ? now : new Set([...now].filter((path) => there.has(path)))));
  }, [there]);

  const pick = useCallback<Pick>((item, through) => {
    const [from, to] = [last.current, item.path].map((path) => through?.findIndex((other) => other.path === path) ?? -1) as [number, number];
    last.current = item.path;
    setPicked((now) => {
      const next = new Set(now);
      if (through && from >= 0) for (const { path } of through.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(path);
      else if (through || !next.delete(item.path)) next.add(item.path);
      return next;
    });
  }, []);
  const all = useCallback(() => setPicked((now) => new Set([...now, ...list.map(({ path }) => path)])), [list]);
  const clear = useCallback(() => setPicked(new Set()), []);
  const items = useMemo(() => [...there.values()].filter(({ path }) => picked.has(path)), [there, picked]);
  const onKeyDown = (event: KeyboardEvent) => {
    // In a dialog or a menu it is meant for that.
    if (event.key === "Escape" && items.length > 0 && !(event.target as Element).closest("dialog, [role=menu]")) clear();
  };
  return { items, has: ({ path }) => picked.has(path), pick, all, clear, onKeyDown };
}

/** "3 files", "2 folders", "5 items" when there are both. */
export function countItems(items: Found[]): string {
  const folders = items.filter(({ kind }) => kind === "directory").length;
  return count(items.length, folders === 0 ? "file" : folders === items.length ? "folder" : "item");
}

/** What was picked last, and where on the screen it was. */
let clicked: { box: HTMLElement; top: number } | null = null;

/**
 * For a row or a tile: with a finger, press and hold picks it. There is nothing that could come near its box without
 * touching it, so until something is picked no boxes are there.
 */
export function useHold(item: Found, pick: Pick): HTMLAttributes<HTMLElement> {
  const timer = useRef(0);
  const end = () => window.clearTimeout(timer.current);
  useEffect(() => end, []);
  return {
    onPointerDown: (event) => {
      if (event.pointerType === "mouse" || (event.target as Element).closest("input, .menu")) return;
      const box = event.currentTarget;
      timer.current = window.setTimeout(() => {
        letGoWithoutClick();
        clicked = { box, top: box.getBoundingClientRect().top };
        pick(item);
      }, 500);
    },
    onPointerUp: end,
    onPointerCancel: end, // the page is being scrolled
    onContextMenu: (event) => {
      if ((event.nativeEvent as PointerEvent).pointerType !== "mouse") event.preventDefault();
    },
  };
}

/**
 * The finger is still down, and lifting it makes a click. By then the bar for what is picked has come up, so that would
 * be on whatever is below the finger now, such as "Delete".
 */
function letGoWithoutClick(): void {
  const over = new AbortController();
  const swallow = (event: Event) => {
    event.stopPropagation();
    event.preventDefault();
  };
  window.addEventListener("click", swallow, { capture: true, signal: over.signal });
  window.addEventListener("pointerdown", () => over.abort(), { signal: over.signal });
  for (const type of ["pointerup", "pointercancel"]) {
    window.addEventListener(type, () => window.setTimeout(() => over.abort(), 50), { signal: over.signal });
  }
}

/** The box in front of a name or on a picture. `among` is the list it stands in, for picking with the shift key. */
export function Tick({ item, picked, among, pick }: { item: Found; picked: boolean; among: Found[]; pick: Pick }) {
  return (
    <input
      type="checkbox"
      className="tick"
      aria-label={`Select ${nameOf(item.path)}`}
      checked={picked}
      onMouseDown={(event) => event.shiftKey && event.preventDefault()} // it would mark the text up to here as well
      onChange={(event) => {
        clicked = { box: event.currentTarget, top: event.currentTarget.getBoundingClientRect().top };
        pick(item, (event.nativeEvent as MouseEvent).shiftKey ? among : undefined);
      }}
    />
  );
}

export function SelectionBar({
  selection,
  onOpen,
  onSave,
  onAsk,
}: {
  selection: Selection;
  onOpen: (item: Found) => void;
  onSave: (items: Found[]) => void;
  onAsk: (what: "rename" | "move" | "delete", items: Found[]) => void;
}) {
  const { items, all, clear } = selection;
  const [first] = items;

  // The bar comes and goes above the list. Whoever ticks one row after the other should find the next one where it was.
  // Looked at after every pick, and forgotten then: later on the page may have been scrolled.
  useLayoutEffect(() => {
    if (clicked?.box.isConnected) window.scrollBy(0, clicked.box.getBoundingClientRect().top - clicked.top);
    clicked = null;
  });

  if (!first) return null;
  const one = items.length === 1 ? first : null;
  return (
    <div className="selection panel" role="group" aria-label="Selection">
      <p role="status">
        {one ? (
          <>
            <strong>{nameOf(one.path)}</strong> {one.size !== undefined && <span>{formatBytes(one.size)}</span>}
          </>
        ) : (
          <strong>{countItems(items)} selected</strong>
        )}
      </p>
      <button type="button" className="link quiet" onClick={all}>
        Select all
      </button>
      <button type="button" className="link quiet" onClick={clear}>
        Clear
      </button>
      <span className="doing">
        {one && (
          <button type="button" className="link" onClick={() => onOpen(one)}>
            <Icon name="open" />
            Open
          </button>
        )}
        <button type="button" className="link plain" onClick={() => onSave(items)}>
          <Icon name="import" />
          Save
        </button>
        {one && (
          <button type="button" className="link plain" onClick={() => onAsk("rename", items)}>
            <Icon name="rename" />
            Rename
          </button>
        )}
        <button type="button" className="link plain" onClick={() => onAsk("move", items)}>
          <Icon name="move" />
          Move
        </button>
        <button type="button" className="link bad" onClick={() => onAsk("delete", items)}>
          <Icon name="trash" />
          Delete
        </button>
      </span>
    </div>
  );
}
