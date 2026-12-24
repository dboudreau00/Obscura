/** Pick the folder something goes into, one level at a time. */

import { useEffect, useState } from "react";

import { Dialog } from "./Dialog.tsx";
import { countItems } from "./Selection.tsx";
import { messageOf, useAction } from "./actions.ts";
import { folderOf, join, nameOf } from "./paths.ts";
import type { Found } from "./protocol.ts";
import type { OpenPlace } from "./vaultClient.ts";

export function MoveDialog({
  place,
  items,
  onMove,
  onClose,
}: {
  place: OpenPlace;
  items: Found[];
  onMove: (into: string) => Promise<void>;
  onClose: () => void;
}) {
  const [first] = items;
  /** The folder that all of them are in. Null when they come from several, and then any folder is a place to go. */
  const from = first && items.every(({ path }) => folderOf(path) === folderOf(first.path)) ? folderOf(first.path) : null;
  const [into, setInto] = useState(from ?? "");
  const [folders, setFolders] = useState<string[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();

  useEffect(() => {
    let current = true;
    setFolders(null);
    place.call("list", { path: into }).then(
      ({ entries }) => {
        if (!current) return;
        setProblem(null);
        // A folder cannot go into itself, so it is not offered as a way.
        const names = entries.filter(({ kind, name }) => kind === "directory" && !items.some(({ path }) => path === join(into, name)));
        setFolders(names.map(({ name }) => name));
      },
      (error: unknown) => current && setProblem(messageOf(error)),
    );
    return () => {
      current = false;
    };
  }, [place, into, items]);

  return (
    <Dialog
      title={items.length === 1 && first ? `Move “${nameOf(first.path)}”` : `Move ${countItems(items)}`}
      confirm="Move here"
      disabled={into === from}
      action={action}
      onConfirm={() => onMove(into)}
      onClose={onClose}
    >
      <p>
        To <strong>{into || "All files"}</strong>
      </p>
      <ul className="folders" aria-label="Folders">
        {into && (
          <li>
            <button type="button" onClick={() => setInto(folderOf(into))}>
              Up to {nameOf(folderOf(into)) || "All files"}
            </button>
          </li>
        )}
        {folders?.map((name) => (
          <li key={name}>
            <button type="button" onClick={() => setInto(join(into, name))}>
              {name}
            </button>
          </li>
        ))}
        {folders?.length === 0 && <li className="hint">No folders in here.</li>}
      </ul>
      {problem && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
    </Dialog>
  );
}
