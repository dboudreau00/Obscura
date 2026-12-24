/** One image over the whole window. Decrypted in the worker, shown from memory, and gone when it is closed. */

import { useEffect, useRef, useState } from "react";

import { Icon } from "./Icon.tsx";
import { isGoodbye, messageOf } from "./actions.ts";
import { imageType, nameOf } from "./paths.ts";
import { show, takeBack } from "./pictures.ts";
import type { Found } from "./protocol.ts";

type Picture = { state: "loading" } | { state: "failed"; message: string } | { state: "ready"; url: string; blob: Blob };

export function Preview({
  item,
  items,
  load,
  onShow,
  onSave,
  onClose,
}: {
  item: Found;
  /** All images of the list it was opened from, for going on to the next. */
  items: Found[];
  load: (item: Found) => Promise<Blob>;
  onShow: (item: Found) => void;
  onSave: (blob: Blob, item: Found) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [picture, setPicture] = useState<Picture>({ state: "loading" });
  const name = nameOf(item.path);
  const at = items.findIndex((other) => other.path === item.path);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    let current = true;
    let url: string | null = null;
    setPicture({ state: "loading" });
    load(item).then(
      (data) => {
        if (!current) return;
        // The type comes from the name. The browser refuses to guess it, which is what we want of it elsewhere.
        const blob = data.slice(0, data.size, imageType(item.path) ?? "");
        url = show(blob);
        setPicture({ state: "ready", url, blob });
      },
      (error: unknown) => {
        if (current) isGoodbye(error) ? onClose() : setPicture({ state: "failed", message: messageOf(error) });
      },
    );
    return () => {
      current = false;
      if (url) takeBack(url);
    };
    // Once per image. `load` is a new function every time the list behind this is drawn.
  }, [item.path]);

  const step = (by: number) => {
    const next = items[at + by];
    if (at >= 0 && next) onShow(next);
  };

  return (
    <dialog
      ref={dialog}
      className="preview"
      aria-label={name}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight") step(1);
        if (event.key === "ArrowLeft") step(-1);
      }}
    >
      <header>
        <strong>{name}</strong>
        {items.length > 1 && (
          <>
            <button type="button" className="icon" aria-label="Previous image" disabled={at <= 0} onClick={() => step(-1)}>
              <Icon name="previous" />
            </button>
            <button type="button" className="icon" aria-label="Next image" disabled={at === items.length - 1} onClick={() => step(1)}>
              <Icon name="next" />
            </button>
          </>
        )}
        <button type="button" disabled={picture.state !== "ready"} onClick={() => picture.state === "ready" && onSave(picture.blob, item)}>
          Save
        </button>
        <button type="button" autoFocus onClick={onClose}>
          Close
        </button>
      </header>
      <div className="stage">
        {picture.state === "loading" && <p role="status">Decrypting…</p>}
        {picture.state === "failed" && (
          <p className="error" role="alert">
            {picture.message}
          </p>
        )}
        {picture.state === "ready" && (
          <img
            src={picture.url}
            alt={name}
            onError={() => setPicture({ state: "failed", message: "This browser cannot show this image. Save it to open it with another program." })}
          />
        )}
      </div>
    </dialog>
  );
}
