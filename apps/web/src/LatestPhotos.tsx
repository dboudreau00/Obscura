/** The newest photos of the vault, one of them large. As many as fit into one row. */

import { useLayoutEffect, useRef, useState } from "react";

import { HiddenTiles, HideSwitch, PhotoTile } from "./PhotoTile.tsx";
import type { Selection } from "./Selection.tsx";
import type { Found } from "./protocol.ts";
import type { OpenPlace } from "./vaultClient.ts";

/** More than fit into the widest window. */
export const MOST = 8;

/** One large tile, and small ones as long as there is room for them. */
const thatFit = (width: number): number => (width < 560 ? 3 : Math.min(MOST, 1 + Math.floor((width - 440) / 200)));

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
        </button>
      </header>
      <ul className="film" ref={row}>
        {hidden ? (
          <HiddenTiles count={shown.length} />
        ) : (
          shown.map((item) => <PhotoTile key={item.path} place={place} item={item} among={shown} selection={selection} onOpen={onOpen} />)
        )}
      </ul>
    </section>
  );
}
