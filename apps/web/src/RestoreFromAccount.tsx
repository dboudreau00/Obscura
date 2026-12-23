/** Build the vault file again from the copy of its keys in the account. */

import { useEffect, useState } from "react";

import { Dialog } from "./Dialog.tsx";
import { SignIn } from "./SignIn.tsx";
import { useAction } from "./actions.ts";
import { api, useSession, type ServerConfig } from "./api.ts";
import { formatDate } from "./format.ts";
import type { OpenPlace } from "./vaultClient.ts";

export function RestoreFromAccount({
  config,
  place,
  known,
  onRestored,
  onClose,
}: {
  config: ServerConfig;
  place: OpenPlace;
  /** Id of the vault that was in this place before, if this browser remembers one. */
  known: string | null;
  onRestored: () => void;
  onClose: () => void;
}) {
  const session = useSession();
  const signedIn = session !== null && !session.mfaRequired;
  const replaces = place.found.state === "vault";
  const wanted = place.found.vaultId ?? known;
  const [copies, setCopies] = useState<Array<{ vaultId: string; updatedAt: string }> | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const loading = useAction();
  const action = useAction();
  const { run } = loading;

  useEffect(() => {
    if (!signedIn) return setCopies(null);
    void run(async () => {
      const all = await api.copies();
      // A vault file that is there may only be replaced by its own.
      const fitting = replaces ? all.filter((copy) => copy.vaultId === wanted) : all;
      setCopies(fitting);
      setChosen((fitting.find((copy) => copy.vaultId === wanted) ?? (fitting.length === 1 ? fitting[0] : undefined))?.vaultId ?? null);
    });
  }, [signedIn, run, replaces, wanted]);

  // The form has its own buttons, so it cannot be inside of the dialog's form.
  if (!signedIn) {
    return (
      <div className="door sign-in">
        <h2>Restore from my account</h2>
        {/* A new account has nothing to restore from. */}
        <SignIn
          config={{ ...config, registration: "closed" }}
          isVaultPassword={async (password) => (await place.call("isVaultPassword", { password })).same}
        />
        <button type="button" className="link cancel" onClick={onClose}>
          Cancel
        </button>
      </div>
    );
  }
  return (
    <Dialog
      title="Restore from my account"
      confirm={replaces ? "Replace the vault file" : "Restore"}
      danger={replaces}
      disabled={!chosen}
      action={action}
      onConfirm={async () => {
        if (!chosen) return;
        await place.call("restoreWraps", { vaultId: chosen, keyWraps: await api.copyOf(chosen), replace: replaces });
        onRestored();
      }}
      onClose={onClose}
    >
      {replaces ? (
        <p>
          This vault has its vault file. Replacing it brings back the password, the phrase and the passkeys from the day
          of the copy.
        </p>
      ) : (
        <p>The vault then opens with the password or phrase from the day of the copy.</p>
      )}
      {loading.error && (
        <p className="error" role="alert">
          {loading.error}
        </p>
      )}
      {copies?.length === 0 && <p>{replaces ? "The account has no copy of the keys of this vault." : "The account has no copies of keys."}</p>}
      {copies && copies.length > 0 && (
        <fieldset>
          <legend>Copy of the keys</legend>
          {copies.map((copy) => (
            <label key={copy.vaultId} className="check">
              <input type="radio" name="copy" checked={chosen === copy.vaultId} onChange={() => setChosen(copy.vaultId)} />
              {copy.vaultId === wanted ? "This vault" : `Vault ending in ${copy.vaultId.slice(-4)}`}, copy from {formatDate(copy.updatedAt)}
            </label>
          ))}
        </fieldset>
      )}
    </Dialog>
  );
}
