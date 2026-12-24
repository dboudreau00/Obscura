/** What can be done with files and folders, the same on every page that shows them, one at a time or several at once. */

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";

import { Dialog } from "./Dialog.tsx";
import { MoveDialog } from "./MoveDialog.tsx";
import { Preview } from "./Preview.tsx";
import { countItems } from "./Selection.tsx";
import type { Notify } from "./Toasts.tsx";
import { isGoodbye, messageOf, useAction } from "./actions.ts";
import { count, save as download, today } from "./format.ts";
import type { Jobs } from "./jobs.ts";
import { folderOf, imageType, join, nameOf } from "./paths.ts";
import type { Failure, Found } from "./protocol.ts";
import type { Page, ResultBoard } from "./results.ts";
import type { OpenPlace } from "./vaultClient.ts";

/** Above this an image is saved instead of shown. The browser would need several times as much to decode it. */
const MAX_PREVIEW = 80 * 1024 * 1024;

export const canPreview = (item: Found): boolean => item.kind === "file" && imageType(item.path) !== null && (item.size ?? 0) <= MAX_PREVIEW;

type Asking =
  | { what: "rename"; item: Found }
  | { what: "move" | "delete"; items: Found[] }
  | { what: "preview"; item: Found; among: Found[] };

/** Without those that are in a folder which is picked as well. They go where it goes. */
const apart = (items: Found[]): Found[] => {
  const folders = items.filter(({ kind }) => kind === "directory").map(({ path }) => `${path}/`);
  return items.filter(({ path }) => !folders.some((folder) => path.startsWith(folder)));
};

/** What the worker needs of them. */
const bare = (items: Found[]) => items.map(({ path, kind, size }) => ({ path, kind, size }));

const those = (items: Found[], paths: string[]): Found[] => {
  const some = new Set(paths);
  return items.filter(({ path }) => some.has(path));
};

export interface FileActions {
  /** Shows a picture, with the way to the others, and saves anything else. */
  open: (item: Found, among: Found[]) => void;
  save: (items: Found[]) => void;
  /** Deleting files needs no question: they can be brought back. Deleting folders does. */
  ask: (what: "rename" | "move" | "delete", items: Found[]) => void;
  /** The question that is open, to be put somewhere on the page. */
  dialog: ReactNode;
}

export function useFileActions({
  page,
  place,
  jobs,
  board,
  notify,
}: {
  page: Page;
  place: OpenPlace;
  jobs: Jobs;
  board: ResultBoard;
  notify: Notify;
}): FileActions {
  const [asking, setAsking] = useState<Asking | null>(null);
  const failed = useCallback(
    (error: unknown) => {
      if (!isGoodbye(error)) notify(messageOf(error), "bad");
    },
    [notify],
  );

  /** A list of what went wrong stays on the page until somebody has seen it. */
  const report = (text: string, failures: Failure[], stopped: string | null = null) =>
    board.keep(page, () => ({ work: { page, text, failures, stopped } }), text, "bad");

  const fetchFile = async (item: Found): Promise<Blob> =>
    (await jobs.start("Decrypting", (options) => place.call("download", { path: item.path }, options))).blob;

  const save = async (items: Found[]) => {
    const [first] = items;
    if (!first) return;
    if (items.length === 1 && first.kind === "file") return download(await fetchFile(first), nameOf(first.path));
    const { summary, blob } = await jobs.start("Decrypting", (options) => place.call("bundle", { items: bare(items) }, options));
    download(blob, items.length === 1 ? `${nameOf(first.path)}.zip` : `obscura-files-${today()}.zip`);
    if (summary.failures.length > 0) {
      report(`${count(summary.files, "file")} saved, ${summary.failures.length} could not be read.`, summary.failures);
    }
  };

  const undo = async (ids: string[]) => {
    const { paths, failed } =
      ids.length === 1 ? await place.call("trashRestore", { ids }) : await jobs.start("Restoring", (options) => place.call("trashRestore", { ids }, options));
    if (failed > 0) notify(`Restored ${count(paths.length, "file")}. ${failed} could not be restored.`, "bad");
    else notify(paths.length === 1 ? `Restored ${paths[0]}.` : `Restored ${count(paths.length, "file")}.`, "good");
  };

  const remove = async (items: Found[]) => {
    const [first] = items;
    if (!first) return;
    let undoable: string[];
    let text: string;
    if (items.length === 1) {
      const { ids, keptFolders } = await place.call("remove", first);
      undoable = ids;
      text = `Moved ${nameOf(first.path)} to the trash.`;
      if (keptFolders.length > 0) text += " Something in it cannot be read, so the folder itself is still there.";
    } else {
      const { ids, keptFolders, done, failures, stopped } = await jobs.start("Deleting", (options) =>
        place.call("removeAll", { items: bare(items) }, options),
      );
      undoable = ids;
      if (failures.length > 0 || stopped) report(`${done.length} of ${items.length} moved to the trash.`, failures, stopped);
      if (done.length === 0) return;
      text = `Moved ${countItems(those(items, done))} to the trash.`;
      if (keptFolders.length > 0) text += " Something in them cannot be read, so a folder is still there.";
    }
    notify(text, "info", undoable.length ? { label: "Undo", run: () => void undo(undoable).catch(failed) } : undefined);
  };

  const move = async (items: Found[], into: string) => {
    const { done, failures, stopped } = await jobs.start("Moving", (options) => place.call("moveAll", { items: bare(items), into }, options));
    if (failures.length > 0 || stopped) report(`${done.length} of ${items.length} moved.`, failures, stopped);
    else notify(`Moved ${countItems(items)} to ${into || "All files"}.`, "good");
  };

  const ask: FileActions["ask"] = (what, picked) => {
    const items = apart(picked);
    const [first] = items;
    if (!first) return;
    if (what === "rename") setAsking({ what, item: first });
    else if (what === "delete" && items.every(({ kind }) => kind === "file")) void remove(items).catch(failed);
    else setAsking({ what, items });
  };

  const open: FileActions["open"] = (item, among) => {
    if (canPreview(item)) setAsking({ what: "preview", item, among: among.filter(canPreview) });
    else void save([item]).catch(failed);
  };

  const close = () => setAsking(null);
  return {
    open,
    save: (items) => void save(apart(items)).catch(failed),
    ask,
    dialog: (
      <>
        {asking?.what === "rename" && (
          <NameDialog
            title={`Rename “${nameOf(asking.item.path)}”`}
            confirm="Rename"
            value={nameOf(asking.item.path)}
            onName={(name) =>
              place.call("move", { from: asking.item.path, to: join(folderOf(asking.item.path), name), kind: asking.item.kind })
            }
            onClose={close}
          />
        )}
        {asking?.what === "move" && (
          <MoveDialog
            place={place}
            items={asking.items}
            onMove={async (into) => {
              const [first] = asking.items;
              if (first && asking.items.length === 1) await place.call("move", { from: first.path, to: join(into, nameOf(first.path)), kind: first.kind });
              else void move(asking.items, into).catch(failed);
            }}
            onClose={close}
          />
        )}
        {asking?.what === "delete" && (
          <DeleteFolders
            items={asking.items}
            onDelete={async () => {
              if (asking.items.length === 1) await remove(asking.items);
              else void remove(asking.items).catch(failed); // the bar at the bottom says how far it is
            }}
            onClose={close}
          />
        )}
        {asking?.what === "preview" && (
          <Preview
            item={asking.item}
            items={asking.among}
            load={fetchFile}
            onShow={(item) => setAsking({ ...asking, item })}
            onSave={(blob, item) => download(blob, nameOf(item.path))}
            onClose={close}
          />
        )}
      </>
    ),
  };
}

export function NameDialog({
  title,
  confirm,
  value = "",
  onName,
  onClose,
}: {
  title: string;
  confirm: string;
  value?: string;
  onName: (name: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState(value);
  const action = useAction();
  const id = useId();
  const field = useRef<HTMLInputElement>(null);

  // Without the extension: that is the part people want to keep.
  useEffect(() => {
    const dot = value.lastIndexOf(".");
    field.current?.setSelectionRange(0, dot > 0 ? dot : value.length);
  }, [value]);

  return (
    <Dialog
      title={title}
      confirm={confirm}
      disabled={!name.trim() || name === value}
      action={action}
      onConfirm={async () => {
        // The vault would take it for a folder and a file in it.
        if (name.includes("/")) throw new Error("a name cannot have a slash in it");
        await onName(name.trim());
      }}
      onClose={onClose}
    >
      <label htmlFor={id}>Name</label>
      <input id={id} ref={field} value={name} autoFocus autoComplete="off" onChange={(event) => setName(event.target.value)} />
    </Dialog>
  );
}

function DeleteFolders({ items, onDelete, onClose }: { items: Found[]; onDelete: () => Promise<void>; onClose: () => void }) {
  const action = useAction();
  const [first] = items;
  const one = items.length === 1 && first;
  return (
    <Dialog
      title={one ? `Delete “${nameOf(one.path)}”?` : `Delete ${countItems(items)}?`}
      confirm="Move to trash"
      danger
      action={action}
      onConfirm={onDelete}
      onClose={onClose}
    >
      <p>
        {one
          ? "The folder goes, and every file in it goes to the trash. You can restore them from there."
          : "The folders go, and every file in them goes to the trash. You can restore them from there."}
      </p>
    </Dialog>
  );
}
