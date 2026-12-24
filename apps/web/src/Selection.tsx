/** Picking several files, and the bar with what can be done with them. */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { count, formatBytes } from "./format.ts";
import { nameOf } from "./paths.ts";
import type { Found } from "./protocol.ts";

export interface Selection {
  /** The picked ones, in the order of the list. */
  items: Found[];
  has: (item: Found) => boolean;
  toggle: (item: Found) => void;
  /** Pick everything from the last one that was ticked up to this one, as they are in `among`. */
  through: (item: Found, among: Found[]) => void;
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

  const toggle = useCallback((item: Found) => {
    last.current = item.path;
    setPicked((now) => {
      const next = new Set(now);
      if (!next.delete(item.path)) next.add(item.path);
      return next;
    });
  }, []);
  const through = useCallback((item: Found, among: Found[]) => {
    const [from, to] = [last.current, item.path].map((path) => among.findIndex((other) => other.path === path)) as [number, number];
    last.current = item.path;
    const some = from < 0 ? [item] : among.slice(Math.min(from, to), Math.max(from, to) + 1);
    setPicked((now) => new Set([...now, ...some.map(({ path }) => path)]));
  }, []);
  const all = useCallback(() => setPicked((now) => new Set([...now, ...list.map(({ path }) => path)])), [list]);
  const clear = useCallback(() => setPicked(new Set()), []);
  const items = useMemo(() => [...there.values()].filter(({ path }) => picked.has(path)), [there, picked]);
  const onKeyDown = (event: KeyboardEvent) => {
    // In a dialog or a menu it is meant for that.
    if (event.key === "Escape" && items.length > 0 && !(event.target as Element).closest("dialog, [role=menu]")) clear();
  };
  return { items, has: ({ path }) => picked.has(path), toggle, through, all, clear, onKeyDown };
}

/** "3 files", "2 folders", "5 items" when there are both. */
export function countItems(items: Found[]): string {
  const folders = items.filter(({ kind }) => kind === "directory").length;
  return count(items.length, folders === 0 ? "file" : folders === items.length ? "folder" : "item");
}

/** The box in front of a name or on a picture. `among` is the list it stands in, for picking with the shift key. */
export function Tick({ item, among, selection }: { item: Found; among: Found[]; selection: Selection }) {
  return (
    <input
      type="checkbox"
      className="tick"
      aria-label={`Select ${nameOf(item.path)}`}
      checked={selection.has(item)}
      onMouseDown={(event) => event.shiftKey && event.preventDefault()} // it would mark the text up to here as well
      onChange={(event) => ((event.nativeEvent as MouseEvent).shiftKey ? selection.through(item, among) : selection.toggle(item))}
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
  if (!first) return null;
  const one = items.length === 1 ? first : null;
  return (
    <div className="selection" role="group" aria-label="Selection">
      <p role="status">
        {one ? (
          <>
            <strong>{nameOf(one.path)}</strong> {one.size !== undefined && <span>{formatBytes(one.size)}</span>}
          </>
        ) : (
          <strong>{countItems(items)} selected</strong>
        )}
      </p>
      {one && (
        <button type="button" onClick={() => onOpen(one)}>
          Open
        </button>
      )}
      <button type="button" onClick={() => onSave(items)}>
        Save
      </button>
      {one && (
        <button type="button" onClick={() => onAsk("rename", items)}>
          Rename
        </button>
      )}
      <button type="button" onClick={() => onAsk("move", items)}>
        Move
      </button>
      <button type="button" className="bad" onClick={() => onAsk("delete", items)}>
        Delete
      </button>
      <button type="button" className="link" onClick={all}>
        Select all
      </button>
      <button type="button" className="link" onClick={clear}>
        Clear
      </button>
    </div>
  );
}
