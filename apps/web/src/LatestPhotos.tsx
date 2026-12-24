/** The newest photos of the vault, one of them large. As many as fit into one row. */

import { useLayoutEffect, useRef, useState } from "react";

import { Icon } from "./Icon.tsx";
import { HiddenTiles, HideSwitch, PhotoTile } from "./PhotoTile.tsx";
import type { Selection } from "./Selection.tsx";
import type { Found } from "./protocol.ts";
import type { OpenPlace } from "./vaultClient.ts";

/** As many as fit into the widest window. */
export const MOST = 6;

/** One large tile, and small ones as long as there is room for them. On a phone two of them stand beside the large one. */
const thatFit = (width: number): number => (width < 860 ? 3 : Math.min(MOST, 4 + Math.floor((width - 860) / 420)));

export function LatestPhotos({
  place,
  photos,
  hidden,
  onHide,
  selection,
  onOpen,
  onAll,
}: {
  place: OpenPlace;
  photos: Found[];
  hidden: boolean;
  onHide: (hidden: boolean) => void;
  selection: Selection;
  onOpen: (item: Found) => void;
  onAll: () => void;
}) {
  const row = useRef<HTMLUListElement>(null);
  const [fit, setFit] = useState(4);

  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return;
    const measure = () => setFit(Math.max(1, thatFit(element.clientWidth)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const shown = photos.slice(0, fit);
  return (
    <section className="latest" aria-labelledby="latest-photos">
      <header>
        <h2 id="latest-photos">Latest photos</h2>
        <HideSwitch hidden={hidden} onChange={onHide} />
        <button type="button" className="link" onClick={onAll}>
          View all
          <Icon name="arrow" />
        </button>
      </header>
      <ul className={selection.items.length > 0 ? "film picking" : "film"} data-count={shown.length} ref={row}>
        {hidden ? (
          <HiddenTiles count={shown.length} />
        ) : (
          shown.map((item) => (
            <PhotoTile key={item.path} place={place} item={item} picked={selection.has(item)} among={shown} pick={selection.pick} onOpen={onOpen} />
          ))
        )}
      </ul>
    </section>
  );
}
