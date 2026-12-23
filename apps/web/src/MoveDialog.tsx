/** Pick the folder something goes into, one level at a time. */

import { useEffect, useState } from "react";

import { Dialog } from "./Dialog.tsx";
import { messageOf, useAction } from "./actions.ts";
import { folderOf, join, nameOf } from "./paths.ts";
import type { Found } from "./protocol.ts";
import type { OpenPlace } from "./vaultClient.ts";

export function MoveDialog({
  place,
  item,
  onMoved,
  onClose,
}: {
  place: OpenPlace;
  item: Found;
  onMoved: () => void;
  onClose: () => void;
}) {
  const from = folderOf(item.path);
  const [into, setInto] = useState(from);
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
        setFolders(entries.filter((entry) => entry.kind === "directory" && join(into, entry.name) !== item.path).map((entry) => entry.name));
      },
      (error: unknown) => current && setProblem(messageOf(error)),
    );
    return () => {
      current = false;
    };
  }, [place, into, item.path]);

  return (
    <Dialog
      title={`Move “${nameOf(item.path)}”`}
      confirm="Move here"
      disabled={into === from}
      action={action}
      onConfirm={async () => {
        await place.call("move", { from: item.path, to: join(into, nameOf(item.path)), kind: item.kind });
        onMoved();
      }}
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
