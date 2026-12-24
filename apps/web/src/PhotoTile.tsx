/** One photo in a tile: its picture, its name, and a box to pick it. */

import { memo } from "react";

import { Tick, useHold, type Pick } from "./Selection.tsx";
import { Thumbnail } from "./Thumbnail.tsx";
import { nameOf } from "./paths.ts";
import type { Found } from "./protocol.ts";
import type { OpenPlace } from "./vaultClient.ts";

export interface PhotoTileProps {
  place: OpenPlace;
  item: Found;
  picked: boolean;
  /** All that this one is a part of, for picking from one to another. */
  among: Found[];
  pick: Pick;
  /** A steady one: there can be thousands of these. */
  onOpen: (item: Found) => void;
}

export const PhotoTile = memo(function PhotoTile({ place, item, picked, among, pick, onOpen }: PhotoTileProps) {
  const hold = useHold(item, pick);
  return (
    <li className={picked ? "tile picked" : "tile"} {...hold}>
      <button type="button" className="picture" onClick={() => onOpen(item)}>
        <Thumbnail place={place} item={item} />
        <span className="label">{nameOf(item.path)}</span>
      </button>
      <Tick item={item} picked={picked} among={among} pick={pick} />
    </li>
  );
});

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
    <button type="button" className="link hide" onClick={() => onChange(!hidden)}>
      {hidden ? "Show photos" : "Hide photos"}
    </button>
  );
}
