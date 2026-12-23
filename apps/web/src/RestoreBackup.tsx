/** Put the vault file back from a key backup, on the day it is lost or damaged. */

import { useId, useState } from "react";

import { Dialog } from "./Dialog.tsx";
import { PhraseField } from "./PhraseField.tsx";
import { useAction } from "./actions.ts";
import { formatDate } from "./format.ts";
import type { Result } from "./protocol.ts";
import { vaultClient, type OpenPlace } from "./vaultClient.ts";

/** Far above the size of a real one. Somebody who picks a video by mistake should not wait for it. */
const MAX_BACKUP = 1024 * 1024;

export function RestoreBackup({ place, onRestored, onClose }: { place: OpenPlace; onRestored: () => void; onClose: () => void }) {
  const [backup, setBackup] = useState<(Result<"readBackup"> & { text: string; name: string }) | null>(null);
  const [password, setPassword] = useState("");
  const [phrase, setPhrase] = useState("");
  const action = useAction();
  const id = useId();
  const { state, vaultId } = place.found;
  const replaces = state === "vault";
  const other = backup !== null && replaces && vaultId !== backup.vaultId;

  const choose = (file: File | undefined) =>
    file &&
    void action.run(async () => {
      setBackup(null);
      if (file.size > MAX_BACKUP) throw new Error("that file is too large for a key backup");
      const text = await file.text();
      setBackup({ ...(await vaultClient().call(null, "readBackup", { text })), text, name: file.name });
    });

  return (
    <Dialog
      title="Restore from a key backup"
      confirm={action.busy && backup ? "Restoring…" : replaces ? "Replace the vault file" : "Restore"}
      danger={replaces}
      disabled={!backup || other || (backup.sealed === "password" && !password) || (backup.sealed === "phrase" && !phrase.trim())}
      action={action}
      onConfirm={async () => {
        if (!backup) return;
        await place.call("restoreBackup", {
          text: backup.text,
          ...(backup.sealed === "password" ? { passphrase: password } : {}),
          ...(backup.sealed === "phrase" ? { phrase } : {}),
          replace: replaces,
        });
        onRestored();
      }}
      onClose={onClose}
    >
      {replaces ? (
        <p>
          This vault has its vault file. Replacing it brings back the password, the phrase and the passkeys from the day
          of the backup. What was changed since then stops working, and what was removed since then works again.
        </p>
      ) : (
        <p>The backup puts the vault file back. After that the vault opens with the password or phrase from the day of the backup.</p>
      )}
      <label className="filebutton">
        {backup ? "Choose another file" : "Choose the key backup"}
        <input
          type="file"
          accept=".json,application/json"
          className="hidden-input"
          onChange={(event) => {
            choose(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      </label>
      {backup && (
        <p className="hint">
          {backup.name}, made on {formatDate(backup.made)}
        </p>
      )}
      {other && (
        <p className="error" role="alert">
          This backup belongs to another vault than the one in this place.
        </p>
      )}
      {backup?.sealed === "password" && !other && (
        <>
          <label htmlFor={id}>Password of the backup</label>
          <input id={id} type="password" autoComplete="off" autoFocus value={password} onChange={(event) => setPassword(event.target.value)} />
        </>
      )}
      {backup?.sealed === "phrase" && !other && (
        <PhraseField value={phrase} onChange={setPhrase} label="The recovery phrase that seals the backup" />
      )}
    </Dialog>
  );
}
