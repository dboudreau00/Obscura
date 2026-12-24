/** An open vault: its files, and everything else behind the menu. */

import { useState } from "react";

import { Account } from "./Account.tsx";
import { CheckExport } from "./CheckExport.tsx";
import { Dialog } from "./Dialog.tsx";
import { Documents } from "./Documents.tsx";
import { Files } from "./Files.tsx";
import { ImportPanel } from "./ImportPanel.tsx";
import { JobBar } from "./JobBar.tsx";
import { KeepNotice } from "./KeepNotice.tsx";
import { LockMark } from "./LockMark.tsx";
import { whereIs, type OpenVault } from "./LockedView.tsx";
import { Menu } from "./Menu.tsx";
import { Photos } from "./Photos.tsx";
import { ReactiveToggle } from "./Reactive.tsx";
import { Security } from "./Security.tsx";
import type { Notify } from "./Toasts.tsx";
import { Trash } from "./Trash.tsx";
import { followKeys } from "./accountCopy.ts";
import { useAction } from "./actions.ts";
import type { ServerConfig } from "./api.ts";
import { useAutoLock } from "./autoLock.ts";
import { useJobs, useLeaveWarning } from "./jobs.ts";
import { takeAllBack } from "./pictures.ts";
import type { NewPhrase } from "./protocol.ts";
import { useResults, type Page } from "./results.ts";
import { isPhraseUnconfirmed } from "./unconfirmedPhrases.ts";
import { updateVault } from "./vaultList.ts";

const PAGES: { id: Page; label: string }[] = [
  { id: "files", label: "Files" },
  { id: "photos", label: "Photos" },
  { id: "documents", label: "Documents" },
  { id: "trash", label: "Trash" },
  { id: "import", label: "Import" },
  { id: "security", label: "Security" },
  { id: "check", label: "Check and export" },
  { id: "account", label: "Account" },
];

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

  return (
    <>
      <header className="masthead">
        <LockMark state={jobs.current ? "working" : "unlocked"} size={40} idPrefix="head" />
        <div className="where">
          <h1>{name}</h1>
          <p>{whereIs(entry)}</p>
        </div>
        <button
          type="button"
          className="ghost"
          disabled={locking.busy}
          onClick={() => (jobs.current ? setConfirming(true) : void locking.run(lock))}
        >
          Lock
        </button>
        <Menu
          label="Menu"
          className="ghost"
          items={PAGES.filter(({ id }) => id !== "account" || server).map(({ id, label }) => ({
            label,
            current: id === page,
            run: () => setPage(id),
          }))}
          footer={<ReactiveToggle on={reactive} onChange={onReactive} />}
        >
          Menu
        </Menu>
      </header>

      <main>
        {!ownsFiles && (
          <p className="notice bad" role="alert">
            The files in this place belong to another vault than the one that is open, or there are none. If a key
            backup was restored here, it was probably the wrong place.
          </p>
        )}
        {page !== "security" && isPhraseUnconfirmed(vaultId) && (
          <div className="notice keep">
            <p>Nobody has confirmed the recovery phrase of this vault. Without it, a forgotten password can cost you the files.</p>
            <div className="actions">
              <button type="button" onClick={() => setPage("security")}>
                Go to the phrase
              </button>
            </div>
          </div>
        )}
        {page === "files" && place.found.home === "browser" && <KeepNotice />}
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
          <Account config={server} place={place} vaultId={vaultId} trial={entry === null} notify={notify} />
        )}
        {page === "check" && <CheckExport place={place} jobs={jobs} board={board} notify={notify} />}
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
    </>
  );
}
