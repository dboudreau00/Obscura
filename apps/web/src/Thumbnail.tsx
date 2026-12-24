/**
 * The small picture in a tile, for as long as the tile is on the screen or close to it.
 *
 * Tiles that have scrolled away give their picture back. The worker keeps a good number of finished ones, so it is there
 * again at once when somebody scrolls back, and what has scrolled away before its turn is not even begun.
 */

import { useEffect, useRef, useState } from "react";

import { Glyph } from "./Glyph.tsx";
import { mediumOf } from "./paths.ts";
import { show, takeBack } from "./pictures.ts";
import type { Found } from "./protocol.ts";
import type { OpenPlace } from "./vaultClient.ts";

/** One for all tiles: a page of photos has thousands. */
const watched = new Map<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | null = null;

function watch(element: Element, onChange: (visible: boolean) => void): () => void {
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) watched.get(target)?.(isIntersecting);
    },
    { rootMargin: "200px 0px" },
  );
  watched.set(element, onChange);
  observer.observe(element);
  return () => {
    watched.delete(element);
    observer?.unobserve(element);
  };
}

/** Rounded up, so that a window that is dragged wider does not have every picture made again for every pixel. */
const roughly = (length: number): number => Math.ceil((length * Math.min(3, window.devicePixelRatio || 1)) / 64) * 64;

export function Thumbnail({ place, item }: { place: OpenPlace; item: Found }) {
  const box = useRef<HTMLSpanElement>(null);
  const [picture, setPicture] = useState<{ url: string } | "none" | null>(null);
  const { path, size, modifiedAt } = item;
  const video = mediumOf(path) === "video";

  useEffect(() => {
    const element = box.current;
    if (!element || video) return;
    let stop: AbortController | null = null;
    let url: string | null = null;

    const clear = () => {
      stop?.abort();
      stop = null;
      if (url) takeBack(url);
      url = null;
      setPicture((now) => (now === "none" ? now : null));
    };
    const ask = () => {
      const { width, height } = element.getBoundingClientRect();
      const mine = (stop = new AbortController());
      place.call("thumbnail", { path, size, modifiedAt, width: roughly(width), height: roughly(height) }, { signal: mine.signal }).then(
        ({ picture }) => {
          if (mine.signal.aborted) return;
          if (!picture) return setPicture("none");
          url = show(picture);
          setPicture({ url });
        },
        () => {
          // Scrolled on, locked, or the storage is away. The tile has its name either way.
        },
      );
    };
    const unwatch = watch(element, (visible) => (visible ? stop || ask() : clear()));
    return () => {
      unwatch();
      clear();
    };
  }, [place, path, size, modifiedAt, video]);

  return (
    <span className="thumbnail" ref={box}>
      {video || picture === "none" ? (
        <Glyph kind={video ? "video" : "image"} />
      ) : (
        // The name is on the tile. Read out twice it would only be in the way.
        picture && <img src={picture.url} alt="" draggable={false} />
      )}
    </span>
  );
}
