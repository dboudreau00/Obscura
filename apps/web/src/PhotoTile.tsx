/** One photo in a tile: its picture, its name, and a box to pick it. */

import { Tick, type Selection } from "./Selection.tsx";
import { Thumbnail } from "./Thumbnail.tsx";
import { nameOf } from "./paths.ts";
import type { Found } from "./protocol.ts";
import type { OpenPlace } from "./vaultClient.ts";

export function PhotoTile({
  place,
  item,
  among,
  selection,
  onOpen,
}: {
  place: OpenPlace;
  item: Found;
  among: Found[];
  selection: Selection;
  onOpen: (item: Found) => void;
}) {
  return (
    <li className={selection.has(item) ? "tile picked" : "tile"}>
      <button type="button" className="picture" onClick={() => onOpen(item)}>
        <Thumbnail place={place} item={item} />
        <span className="label">{nameOf(item.path)}</span>
      </button>
      <Tick item={item} among={among} selection={selection} />
    </li>
  );
}

/** Tiles without pictures and without names, for when photos are hidden. As many and as large as the real ones. */
export const HiddenTiles = ({ count }: { count: number }) => (
  <>
    {Array.from({ length: count }, (_, i) => (
      <li key={i} className="tile" aria-hidden />
    ))}
  </>
);

export function HideSwitch({ hidden, onChange }: { hidden: boolean; onChange: (hidden: boolean) => void }) {
  return (
    <button type="button" className="link" onClick={() => onChange(!hidden)}>
      {hidden ? "Show photos" : "Hide photos"}
    </button>
  );
}
