/** What was deleted. It stays here until somebody empties it: nothing expires in a vault only you can read. */

import { useCallback, useEffect, useState } from "react";

import type { TrashEntry } from "@obscura/crypto-core";

import { Dialog } from "./Dialog.tsx";
import { Icon } from "./Icon.tsx";
import type { Notify } from "./Toasts.tsx";
import { isGoodbye, useAction } from "./actions.ts";
import { useChanges } from "./changes.ts";
import { count, formatBytes, formatDate } from "./format.ts";
import { Nothing, PageHead, useKeptFocus } from "./pages.tsx";
import type { OpenPlace } from "./vaultClient.ts";

export function Trash({ place, notify }: { place: OpenPlace; notify: Notify }) {
  const [entries, setEntries] = useState<TrashEntry[] | null>(null);
  const [asking, setAsking] = useState<TrashEntry | "all" | null>(null);
  const deleting = useAction();
  const loading = useAction();
  const restoring = useAction(useCallback((message: string, error: unknown) => void (isGoodbye(error) || notify(message, "bad")), [notify]));

  const changes = useChanges(place);
  const { run } = loading;
  useEffect(() => {
    let current = true;
    void run(async () => {
      const { entries } = await place.call("trashList", {});
      if (current) setEntries(entries);
    });
    return () => {
      current = false;
    };
  }, [run, place, changes]);

  /** Off the list at once, so that nobody presses the button again while the list is read anew. */
  const gone = (id: string) => setEntries((all) => all && all.filter((entry) => entry.id !== id));

  useKeptFocus(entries);
  const total = entries?.reduce((sum, entry) => sum + entry.size, 0) ?? 0;

  return (
    <>
      <PageHead title="Trash">
        {entries && entries.length > 0 && (
          <div className="tools">
            <button type="button" onClick={() => setAsking("all")}>
              Empty the trash ({formatBytes(total)})
            </button>
          </div>
        )}
      </PageHead>
      {loading.error && (
        <p className="error" role="alert">
          {loading.error}
        </p>
      )}
      {entries?.length === 0 && <Nothing>The trash is empty.</Nothing>}
      {entries && entries.length > 0 && (
        <div className="panel list">
          <ul className="entries acts">
            {entries.map((entry) => (
              <li key={entry.id}>
                <span className="name">
                  <Icon name="file" />
                  <span className="label">{entry.originalPath ?? "A file whose name is lost"}</span>
                </span>
                <span className="details">
                  <span className="size">{formatBytes(entry.size)}</span>
                  <span className="date">{entry.deletedAt && formatDate(entry.deletedAt)}</span>
                </span>
                <span className="row-actions">
                  <button
                    type="button"
                    disabled={restoring.busy}
                    onClick={() =>
                      void restoring.run(async () => {
                        const { paths } = await place.call("trashRestore", { ids: [entry.id] });
                        gone(entry.id);
                        notify(`Restored ${paths[0]}.`, "good");
                      })
                    }
                  >
                    Restore
                  </button>
                  <button type="button" className="quiet bad" onClick={() => setAsking(entry)}>
                    Delete forever
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {asking && (
        <Dialog
          title={asking === "all" ? "Empty the trash?" : "Delete this file forever?"}
          confirm={asking === "all" ? "Empty the trash" : "Delete forever"}
          danger
          action={deleting}
          onConfirm={async () => {
            if (asking === "all") {
              const { purged, reclaimedBytes, failed } = await place.call("trashEmpty", {});
              notify(
                `Deleted ${count(purged, "file")}, ${formatBytes(reclaimedBytes)}.` + (failed ? ` ${failed} could not be deleted.` : ""),
                failed ? "bad" : "good",
              );
            } else {
              await place.call("trashPurge", { id: asking.id });
              gone(asking.id);
            }
          }}
          onClose={() => setAsking(null)}
        >
          <p>
            {asking === "all"
              ? `${count(entries?.length ?? 0, "file")} will be gone for good. Nobody can bring them back.`
              : `${asking.originalPath ?? "The file"} will be gone for good. Nobody can bring it back.`}
          </p>
        </Dialog>
      )}
    </>
  );
}
