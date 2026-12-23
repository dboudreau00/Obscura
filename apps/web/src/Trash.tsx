/** What was deleted. It stays here until somebody empties it: nothing expires in a vault only you can read. */

import { useCallback, useEffect, useState } from "react";

import type { TrashEntry } from "@obscura/crypto-core";

import { Dialog } from "./Dialog.tsx";
import { Glyph } from "./Glyph.tsx";
import type { Notify } from "./Toasts.tsx";
import { isGoodbye, messageOf, useAction } from "./actions.ts";
import { count, formatBytes, formatDate } from "./format.ts";
import type { OpenPlace } from "./vaultClient.ts";

export function Trash({ place, notify }: { place: OpenPlace; notify: Notify }) {
  const [entries, setEntries] = useState<TrashEntry[] | null>(null);
  const [asking, setAsking] = useState<TrashEntry | "all" | null>(null);
  const deleting = useAction();
  const loading = useAction();
  const restoring = useAction(useCallback((message: string, error: unknown) => void (isGoodbye(error) || notify(message, "bad")), [notify]));

  const refresh = useCallback(async () => setEntries((await place.call("trashList", {})).entries), [place]);
  const { run } = loading;
  useEffect(() => void run(refresh), [run, refresh]);

  const total = entries?.reduce((sum, entry) => sum + entry.size, 0) ?? 0;

  return (
    <section className="panel">
      <h2>Trash</h2>
      {loading.error && (
        <p className="error" role="alert">
          {loading.error}
        </p>
      )}
      {entries?.length === 0 && <p className="hint">The trash is empty.</p>}
      {entries && entries.length > 0 && (
        <>
          <ul className="entries">
            {entries.map((entry) => (
              <li key={entry.id}>
                <span className="name">
                  <Glyph kind="file" />
                  <span className="label">{entry.originalPath ?? "A file whose name is lost"}</span>
                </span>
                <span className="details">
                  <span>{formatBytes(entry.size)}</span>
                  {entry.deletedAt && <span>{formatDate(entry.deletedAt)}</span>}
                </span>
                <span className="row-actions">
                  <button
                    type="button"
                    disabled={restoring.busy}
                    onClick={() =>
                      void restoring.run(async () => {
                        const { paths } = await place.call("trashRestore", { ids: [entry.id] });
                        notify(`Restored ${paths[0]}.`, "good");
                        await refresh();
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
          <div className="actions">
            <button type="button" onClick={() => setAsking("all")}>
              Empty the trash ({formatBytes(total)})
            </button>
          </div>
        </>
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
            }
            await refresh();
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
    </section>
  );
}
