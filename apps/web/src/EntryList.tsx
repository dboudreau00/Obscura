/** Files and folders, one in a row. */

import { memo } from "react";

import { Icon } from "./Icon.tsx";
import { Menu } from "./Menu.tsx";
import { Tick, useHold, type Pick, type Selection } from "./Selection.tsx";
import type { FileActions } from "./fileActions.tsx";
import { formatBytes, formatDate } from "./format.ts";
import { folderOf, mediumOf, nameOf } from "./paths.ts";
import type { Found } from "./protocol.ts";
import { useSteady } from "./steady.ts";

export function EntryList({
  items,
  among = items,
  selection,
  actions,
  onOpen,
  where = false,
  counts,
}: {
  items: Found[];
  /** All that these are a part of, for picking from one to another. */
  among?: Found[];
  selection: Selection;
  actions: FileActions;
  onOpen: (item: Found) => void;
  /** Say in which folder each one is. */
  where?: boolean;
  /** Files in each folder by its name, once that is known. */
  counts?: ReadonlyMap<string, number> | null;
}) {
  const save = useSteady(actions.save);
  const ask = useSteady(actions.ask);
  return (
    <ul className="entries">
      {items.map((item) => (
        <Row
          key={`${item.kind}:${item.path}`}
          item={item}
          among={among}
          where={where ? folderOf(item.path) || "All files" : null}
          files={item.kind === "directory" ? (counts?.get(nameOf(item.path)) ?? (counts ? 0 : null)) : null}
          picked={selection.has(item)}
          pick={selection.pick}
          onOpen={onOpen}
          onSave={save}
          onAsk={ask}
        />
      ))}
    </ul>
  );
}

interface RowProps {
  item: Found;
  among: Found[];
  where: string | null;
  files: number | null;
  picked: boolean;
  pick: Pick;
  onOpen: (item: Found) => void;
  onSave: FileActions["save"];
  onAsk: FileActions["ask"];
}

/** Drawn again only when something about it is different: there can be thousands of them. */
const Row = memo(function Row({ item, among, where, files, picked, pick, onOpen, onSave, onAsk }: RowProps) {
  const name = nameOf(item.path);
  const isFolder = item.kind === "directory";
  const medium = mediumOf(item.path);
  const hold = useHold(item, pick);
  // A folder has one line everywhere. What is known about a file goes below its name where there is little room.
  return (
    <li className={`${isFolder && where === null ? "folder" : ""}${picked ? " picked" : ""}`} {...hold}>
      <Tick item={item} picked={picked} among={among} pick={pick} />
      <button type="button" className={isFolder ? "name dir" : "name"} onClick={() => onOpen(item)}>
        <Icon name={isFolder ? "folder" : (medium ?? "file")} />
        <span className="label">{name}</span>
      </button>
      <span className="details">
        {where !== null && <span className="where">{where}</span>}
        {isFolder ? (
          // The place is kept free until the number is known.
          where === null && (
            <span className="files">
              {files !== null && (
                <>
                  {files.toLocaleString()}
                  <span className="unit">{files === 1 ? " file" : " files"}</span>
                </>
              )}
            </span>
          )
        ) : (
          <>
            <span className="size">{item.size !== undefined && formatBytes(item.size)}</span>
            <span className="date">{item.modifiedAt !== undefined && formatDate(item.modifiedAt)}</span>
          </>
        )}
      </span>
      {isFolder && <Icon name="next" />}
      <Menu
        label={`Actions for ${name}`}
        items={[
          ...(isFolder ? [] : [{ label: "Save to this device", run: () => onSave([item]) }]),
          { label: "Rename", run: () => onAsk("rename", [item]) },
          { label: "Move", run: () => onAsk("move", [item]) },
          ...(picked ? [] : [{ label: "Select", run: () => pick(item) }]),
          { label: "Delete", danger: true, run: () => onAsk("delete", [item]) },
        ]}
      >
        <Icon name="more" />
      </Menu>
    </li>
  );
});
