/** An open vault: its files, and everything else behind the menu. */

import { useState } from "react";

import { Dialog } from "./Dialog.tsx";
import { Files } from "./Files.tsx";
import { ImportPanel } from "./ImportPanel.tsx";
import { JobBar } from "./JobBar.tsx";
import { KeepNotice } from "./KeepNotice.tsx";
import { LockMark } from "./LockMark.tsx";
import { whereIs, type OpenVault } from "./LockedView.tsx";
import { MaintenancePanel } from "./MaintenancePanel.tsx";
import { Menu } from "./Menu.tsx";
import type { Notify } from "./Toasts.tsx";
import { Trash } from "./Trash.tsx";
import { useAction } from "./actions.ts";
import { useJobs, useLeaveWarning } from "./jobs.ts";
import type { NewPhrase } from "./protocol.ts";

type Page = "files" | "trash" | "import" | "maintenance";

const PAGES: { id: Page; label: string }[] = [
  { id: "files", label: "Files" },
  { id: "trash", label: "Trash" },
  { id: "import", label: "Import" },
  { id: "maintenance", label: "Keys and check" },
];

export function OpenView({
  vault,
  notify,
  onLocked,
  onPhrase,
}: {
  vault: OpenVault;
  notify: Notify;
  onLocked: () => void;
  onPhrase: (phrase: NewPhrase) => void;
}) {
  const { place, entry, name } = vault;
  const [page, setPage] = useState<Page>("files");
  const jobs = useJobs();
  const [confirming, setConfirming] = useState(false);
  const locking = useAction((message) => notify(message, "bad"));
  useLeaveWarning(jobs.current !== null);

  const lock = async () => {
    jobs.stopAll();
    await place.call("lock", {});
    onLocked();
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
          items={PAGES.map(({ id, label }) => ({ label, current: id === page, run: () => setPage(id) }))}
        >
          Menu
        </Menu>
      </header>

      <main>
        {page === "files" && place.found.home === "browser" && <KeepNotice />}
        {page === "files" && <Files place={place} jobs={jobs} notify={notify} onCheck={() => setPage("maintenance")} />}
        {page === "trash" && <Trash place={place} notify={notify} />}
        {page === "import" && <ImportPanel place={place} jobs={jobs} notify={notify} />}
        {page === "maintenance" && (
          <MaintenancePanel place={place} jobs={jobs} onRecoveryPhrase={onPhrase} notify={notify} />
        )}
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
