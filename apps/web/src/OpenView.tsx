/** An open vault: its files, and everything else that the menu leads to. */

import { useMemo, useState } from "react";

import { Account } from "./Account.tsx";
import { CheckExport } from "./CheckExport.tsx";
import { Dialog } from "./Dialog.tsx";
import { Documents } from "./Documents.tsx";
import { Files } from "./Files.tsx";
import { ImportPanel } from "./ImportPanel.tsx";
import { JobBar } from "./JobBar.tsx";
import { KeepNotice } from "./KeepNotice.tsx";
import { whereIs, type OpenVault } from "./LockedView.tsx";
import { Photos } from "./Photos.tsx";
import { Rail } from "./Rail.tsx";
import { Security } from "./Security.tsx";
import type { Notify } from "./Toasts.tsx";
import { Trash } from "./Trash.tsx";
import { followKeys } from "./accountCopy.ts";
import { useAction } from "./actions.ts";
import type { ServerConfig } from "./api.ts";
import { useAutoLock } from "./autoLock.ts";
import { useJobs, useLeaveWarning } from "./jobs.ts";
import { Surroundings } from "./pages.tsx";
import { takeAllBack } from "./pictures.ts";
import type { NewPhrase } from "./protocol.ts";
import { useResults, type Page } from "./results.ts";
import { isPhraseUnconfirmed } from "./unconfirmedPhrases.ts";
import { updateVault } from "./vaultList.ts";

/** For a vault that is on no list, and so has no settings. */
const DEFAULT_AUTO_LOCK = 15;

export function OpenView({
  vault,
  server,
  covered,
  reactive,
  onReactive,
  notify,
  onLocked,
  onPhrase,
}: {
  vault: OpenVault;
  server: ServerConfig | null;
  /** A recovery phrase is on the screen instead. */
  covered: boolean;
  reactive: boolean;
  onReactive: (on: boolean) => void;
  notify: Notify;
  onLocked: () => void;
  onPhrase: (phrase: NewPhrase) => void;
}) {
  const { place, entry, name, vaultId, ownsFiles } = vault;
  const [autoLock, setAutoLock] = useState(entry?.policy.autoLockMinutes ?? DEFAULT_AUTO_LOCK);
  const [page, setPage] = useState<Page>("files");
  const jobs = useJobs();
  const board = useResults(page, setPage, notify);
  const [confirming, setConfirming] = useState(false);
  const locking = useAction((message) => notify(message, "bad"));
  useLeaveWarning(jobs.current !== null);

  const lock = async () => {
    jobs.stopAll();
    takeAllBack();
    await place.call("lock", {});
    takeAllBack(); // and what was on its way when that was asked
    onLocked();
  };

  // Never while a phrase is waiting to be written down. It is shown this one time.
  useAutoLock(covered ? 0 : autoLock, jobs.current !== null, () => {
    void locking.run(async () => {
      await lock();
      notify("Locked, because it was not used for a while.");
    });
  });

  const changeAutoLock = (minutes: number) => {
    setAutoLock(minutes);
    if (entry) updateVault(entry.id, { policy: { ...entry.policy, autoLockMinutes: minutes } });
  };

  const where = whereIs(entry);
  const trial = entry === null;
  const inBrowser = page === "files" && place.found.home === "browser";
  const remind = page !== "security" && isPhraseUnconfirmed(vaultId);
  const surroundings = useMemo(
    () => ({
      name,
      where,
      trial,
      notices: (
        <>
          {!ownsFiles && (
            <p className="notice bad" role="alert">
              The files in this place belong to another vault than the one that is open, or there are none. If a key
              backup was restored here, it was probably the wrong place.
            </p>
          )}
          {remind && (
            <div className="notice keep">
              <p>Nobody has confirmed the recovery phrase of this vault. Without it, a forgotten password can cost you the files.</p>
              <div className="actions">
                <button type="button" onClick={() => setPage("security")}>
                  Go to the phrase
                </button>
              </div>
            </div>
          )}
          {inBrowser && <KeepNotice />}
        </>
      ),
    }),
    [name, where, trial, ownsFiles, remind, inBrowser],
  );

  return (
    <div className="inside">
      <Rail
        name={name}
        where={where}
        page={page}
        onPage={setPage}
        account={server !== null}
        working={jobs.current !== null}
        reactive={reactive}
        onReactive={onReactive}
        locking={locking.busy}
        onLock={() => (jobs.current ? setConfirming(true) : void locking.run(lock))}
      />

      <main tabIndex={-1}>
        <Surroundings value={surroundings}>
          {page === "files" && (
            <Files
              place={place}
              jobs={jobs}
              board={board}
              notify={notify}
              onCheck={() => setPage("check")}
              onPhotos={() => setPage("photos")}
            />
          )}
          {page === "photos" && <Photos place={place} jobs={jobs} board={board} notify={notify} />}
          {page === "documents" && <Documents place={place} jobs={jobs} board={board} notify={notify} />}
          {page === "trash" && <Trash place={place} notify={notify} />}
          {page === "import" && <ImportPanel place={place} jobs={jobs} board={board} notify={notify} />}
          {page === "security" && (
            <Security
              place={place}
              vaultId={vaultId}
              reactive={reactive}
              notify={notify}
              onPhrase={onPhrase}
              autoLock={autoLock}
              onAutoLock={changeAutoLock}
              onKeysChanged={() => void followKeys(place, vaultId).then((problem) => problem && notify(problem, "bad"))}
            />
          )}
          {page === "account" && server && (
            <Account config={server} place={place} vaultId={vaultId} trial={trial} notify={notify} />
          )}
          {page === "check" && <CheckExport place={place} jobs={jobs} board={board} notify={notify} />}
        </Surroundings>
      </main>

      <JobBar jobs={jobs} />

      {confirming && (
        <Dialog
          title="Stop and lock?"
          confirm="Stop and lock"
          action={locking}
          onConfirm={lock}
          onClose={() => setConfirming(false)}
        >
          <p>{jobs.current?.label ?? "Something"} is not finished. What is done so far is kept.</p>
        </Dialog>
      )}
    </div>
  );
}
