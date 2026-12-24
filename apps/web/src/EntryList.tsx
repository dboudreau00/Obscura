/** Files and folders, one in a row. */

import type { ReactNode } from "react";

import { Glyph } from "./Glyph.tsx";
import { Menu } from "./Menu.tsx";
import { Tick, type Selection } from "./Selection.tsx";
import type { FileActions } from "./fileActions.tsx";
import { formatBytes, formatDate } from "./format.ts";
import { folderOf, mediumOf, nameOf } from "./paths.ts";
import type { Found } from "./protocol.ts";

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
  return (
    <ul className="entries">
      {items.map((item) => (
        <Row
          key={`${item.kind}:${item.path}`}
          item={item}
          among={among}
          where={where ? folderOf(item.path) || "All files" : null}
          files={item.kind === "directory" ? (counts?.get(nameOf(item.path)) ?? (counts ? 0 : null)) : null}
          selection={selection}
          actions={actions}
          onOpen={onOpen}
        />
      ))}
    </ul>
  );
}

function Row({
  item,
  among,
  where,
  files,
  selection,
  actions,
  onOpen,
}: {
  item: Found;
  among: Found[];
  where: string | null;
  files: number | null;
  selection: Selection;
  actions: FileActions;
  onOpen: (item: Found) => void;
}) {
  const name = nameOf(item.path);
  const isFolder = item.kind === "directory";
  const details: ReactNode[] = [
    where,
    files === null ? null : (
      <>
        {files.toLocaleString()}
        <span className="hidden-text">{files === 1 ? " file" : " files"}</span>
      </>
    ),
    item.size === undefined ? null : formatBytes(item.size),
    isFolder || item.modifiedAt === undefined ? null : formatDate(item.modifiedAt),
  ].filter(Boolean);
  return (
    <li className={selection.has(item) ? "picked" : undefined}>
      <Tick item={item} among={among} selection={selection} />
      <button type="button" className={isFolder ? "name dir" : "name"} onClick={() => onOpen(item)}>
        <Glyph kind={isFolder ? "folder" : mediumOf(item.path) === "video" ? "video" : mediumOf(item.path) ? "image" : "file"} />
        <span className="label">{name}</span>
      </button>
      <span className="details">
        {details.map((detail, index) => (
          <span key={index}>{detail}</span>
        ))}
      </span>
      <Menu
        label={`Actions for ${name}`}
        items={[
          ...(isFolder ? [] : [{ label: "Save to this device", run: () => actions.save([item]) }]),
          { label: "Rename", run: () => actions.ask("rename", [item]) },
          { label: "Move", run: () => actions.ask("move", [item]) },
          { label: "Delete", danger: true, run: () => actions.ask("delete", [item]) },
        ]}
      >
        <span aria-hidden>⋯</span>
      </Menu>
    </li>
  );
}
