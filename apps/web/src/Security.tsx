/** Who gets into the vault: the password, the phrase, passkeys, and the key backup for a bad day. */

import { useCallback, useEffect, useId, useState, type FormEvent } from "react";

import type { KeyWrapSummary } from "@obscura/crypto-core";

import { Dialog } from "./Dialog.tsx";
import { PasswordField } from "./PasswordField.tsx";
import { PhraseField } from "./PhraseField.tsx";
import { StrengthMeter } from "./Reactive.tsx";
import type { Notify } from "./Toasts.tsx";
import { useAction } from "./actions.ts";
import { formatDate, save, today } from "./format.ts";
import { PageHead } from "./pages.tsx";
import { canUsePasskeys, createPasskey, discardPasskey } from "./passkeys.ts";
import type { BackupProtection, NewPhrase } from "./protocol.ts";
import type { OpenPlace } from "./vaultClient.ts";

export const MIN_PASSWORD = 8;

/** What is wrong with a new password, or null. */
export const passwordProblem = (password: string, repeat: string): string | null =>
  password.length < MIN_PASSWORD
    ? `Use at least ${MIN_PASSWORD} characters.`
    : password !== repeat
      ? "The two passwords are not the same."
      : null;

/** Drive keeps earlier versions of a file, and the one from before opens with what was just revoked. */
const OLD_VERSIONS =
  " Google Drive still keeps an earlier version of the vault file, which opens with the old one. It deletes that by itself after about 30 days.";

export interface SecurityProps {
  place: OpenPlace;
  vaultId: string;
  reactive: boolean;
  notify: Notify;
  onPhrase: (phrase: NewPhrase) => void;
  /** Minutes until the vault locks itself. 0 is never. */
  autoLock: number;
  onAutoLock: (minutes: number) => void;
  /** After any change of who gets in. A copy of the keys that is somewhere else has to follow. */
  onKeysChanged: () => void;
}

export function Security({ place, vaultId, reactive, notify, onPhrase, autoLock, onAutoLock, onKeysChanged }: SecurityProps) {
  const [keys, setKeys] = useState<KeyWrapSummary[]>([]);
  const loading = useAction();
  const { run } = loading;
  const refresh = useCallback(async () => setKeys((await place.call("keys", {})).keys), [place]);
  useEffect(() => void run(refresh), [run, refresh]);
  const changed = async () => {
    onKeysChanged();
    await refresh();
  };

  return (
    <>
      <PageHead title="Security" />
      {loading.error && (
        <p className="error" role="alert">
          {loading.error}
        </p>
      )}
      <div className="grid">
        <ChangePassword place={place} reactive={reactive} notify={notify} onChanged={changed} />
        <Phrase
          place={place}
          notify={notify}
          onPhrase={(phrase) => {
            onKeysChanged();
            onPhrase(phrase);
          }}
          made={keys.find((key) => key.type === "recovery")?.createdAt}
        />
        <Passkeys place={place} vaultId={vaultId} keys={keys} notify={notify} onChanged={changed} />
        <KeyBackup place={place} notify={notify} />
        <AutoLock minutes={autoLock} onChange={onAutoLock} />
      </div>
    </>
  );
}

function ChangePassword({
  place,
  reactive,
  notify,
  onChanged,
}: {
  place: OpenPlace;
  reactive: boolean;
  notify: Notify;
  onChanged: () => Promise<void>;
}) {
  const [forgotten, setForgotten] = useState(false);
  const [current, setCurrent] = useState("");
  const [phrase, setPhrase] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const wrong = passwordProblem(next, repeat);
    setProblem(wrong);
    if (wrong) return;
    void action.run(async () => {
      const { oldVersionsRemain } = await place.call("changePassword", {
        proof: forgotten ? { phrase } : { password: current },
        next,
      });
      for (const clear of [setCurrent, setPhrase, setNext, setRepeat]) clear("");
      setForgotten(false);
      notify(`Password changed.${oldVersionsRemain ? OLD_VERSIONS : ""}`, oldVersionsRemain ? "bad" : "good");
      await onChanged();
    });
  };

  return (
    <section className="panel tall">
      <h2>Password</h2>
      <form className="fields" onSubmit={submit}>
        {forgotten ? (
          <PhraseField value={phrase} onChange={setPhrase} />
        ) : (
          <PasswordField label="Current password" kind="current-password" value={current} onChange={setCurrent} />
        )}
        <PasswordField label="New password" kind="new-password" value={next} onChange={setNext} />
        {reactive && next && <StrengthMeter value={next} />}
        <PasswordField label="New password again" kind="new-password" value={repeat} onChange={setRepeat} />
        {(problem ?? action.error) && (
          <p className="error" role="alert">
            {problem ?? action.error}
          </p>
        )}
        <p className="hint">
          Whoever has a copy of the vault from before the change can still open that copy with the old password.
        </p>
        <div className="actions apart">
          <button type="submit" disabled={action.busy || !next || !repeat || !(forgotten ? phrase.trim() : current)}>
            {action.busy ? "Changing…" : "Change password"}
          </button>
          <button
            type="button"
            className="link"
            onClick={() => {
              action.clear();
              setForgotten(!forgotten);
            }}
          >
            {forgotten ? "I know the current password" : "I have forgotten the current password"}
          </button>
        </div>
      </form>
    </section>
  );
}

function Phrase({
  place,
  made,
  notify,
  onPhrase,
}: {
  place: OpenPlace;
  made: string | undefined;
  notify: Notify;
  onPhrase: (phrase: NewPhrase) => void;
}) {
  const [asking, setAsking] = useState(false);
  const action = useAction();
  return (
    <section className="panel">
      <h2>Recovery phrase</h2>
      <p>
        {made ? `The 24 words from ${formatDate(made)} open this vault without the password.` : "This vault has no recovery phrase."} If
        they are lost, or somebody else has seen them, make new ones.
      </p>
      <div className="actions">
        <button type="button" onClick={() => setAsking(true)}>
          Make a new phrase
        </button>
      </div>
      {asking && (
        <Dialog
          title="Make a new recovery phrase?"
          confirm="Make a new phrase"
          action={action}
          onConfirm={async () => {
            const { oldVersionsRemain, ...phrase } = await place.call("replacePhrase", {});
            if (oldVersionsRemain) notify(OLD_VERSIONS.trim(), "bad");
            onPhrase(phrase);
          }}
          onClose={() => setAsking(false)}
        >
          <p>The words you have now stop working at once. Have something to write with at hand for the new ones.</p>
        </Dialog>
      )}
    </section>
  );
}

function Passkeys({
  place,
  vaultId,
  keys,
  notify,
  onChanged,
}: {
  place: OpenPlace;
  vaultId: string;
  keys: KeyWrapSummary[];
  notify: Notify;
  onChanged: () => Promise<void>;
}) {
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<KeyWrapSummary | null>(null);
  const [name, setName] = useState("This device");
  const action = useAction();
  const id = useId();
  // Keys in the secure hardware of a phone are listed with them: they are removed the same way.
  const others = keys.filter((key) => key.type === "passkey" || key.type === "device");

  return (
    <section className="panel">
      <header>
        <h2>Passkeys</h2>
        {canUsePasskeys() && (
          <button type="button" className="link" onClick={() => setAdding(true)}>
            Add a passkey
          </button>
        )}
      </header>
      <p>
        Open this vault with your fingerprint, your face or a security key. A passkey works at this address only, and
        the password goes on working next to it.
      </p>
      {others.length > 0 && (
        <ul className="entries plain acts">
          {others.map((key) => (
            <li key={key.id}>
              <span className="name">
                <span className="label">{key.label}</span>
              </span>
              <span className="details">
                <span className="date">{formatDate(key.createdAt)}</span>
              </span>
              <span className="row-actions">
                <button type="button" className="quiet bad" onClick={() => setRemoving(key)}>
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {!canUsePasskeys() && <p className="hint">This browser has no passkeys.</p>}

      {adding && (
        <Dialog
          title="Add a passkey"
          confirm="Continue"
          disabled={!name.trim()}
          action={action}
          onConfirm={async () => {
            const answer = await createPasskey(
              vaultId,
              others.flatMap((key) => key.credentialId ?? []),
            );
            try {
              await place.call("addPasskey", { ...answer, label: name.trim().slice(0, 60) });
            } catch (error) {
              await discardPasskey(answer.credentialId);
              throw error;
            }
            notify("The passkey opens this vault from now on.", "good");
            await onChanged();
          }}
          onClose={() => setAdding(false)}
        >
          <label htmlFor={id}>Name for this passkey</label>
          <input id={id} value={name} autoFocus autoComplete="off" onChange={(event) => setName(event.target.value)} />
        </Dialog>
      )}
      {removing && (
        <Dialog
          title={`Remove “${removing.label}”?`}
          confirm="Remove"
          danger
          action={action}
          onConfirm={async () => {
            const { oldVersionsRemain } = await place.call("revokeKey", { id: removing.id });
            if (removing.type === "passkey" && removing.credentialId) void discardPasskey(removing.credentialId);
            notify(`Removed.${oldVersionsRemain ? OLD_VERSIONS : ""}`, oldVersionsRemain ? "bad" : "good");
            await onChanged();
          }}
          onClose={() => setRemoving(null)}
        >
          <p>It no longer opens this vault. You can delete it from the passkeys of that device as well.</p>
        </Dialog>
      )}
    </section>
  );
}

function KeyBackup({ place, notify }: { place: OpenPlace; notify: Notify }) {
  const [kind, setKind] = useState<BackupProtection["kind"]>("password");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [phrase, setPhrase] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();
  const id = useId();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const wrong = kind === "password" ? passwordProblem(password, repeat) : null;
    setProblem(wrong);
    if (wrong) return;
    void action.run(async () => {
      const protection: BackupProtection =
        kind === "password" ? { kind, passphrase: password } : kind === "phrase" ? { kind, phrase } : { kind };
      const { text } = await place.call("keyBackup", { protection });
      save(new Blob([text], { type: "application/json" }), `obscura-key-backup-${today()}.json`);
      for (const clear of [setPassword, setRepeat, setPhrase]) clear("");
      notify("Key backup saved. Keep it in another place than the vault.", "good");
    });
  };

  return (
    <section className="panel wide">
      <form className="split" onSubmit={submit}>
        <div>
          <h2>Key backup</h2>
          <p>
            A small file for the day the vault file is lost or damaged. Without that file nobody can open the vault, not
            even with the password. It has none of your files in it. Save a new one after every change on this page.
          </p>
          <fieldset>
            <legend>Protect it with</legend>
            {(
              [
                ["password", "A password of its own"],
                ["phrase", "The recovery phrase"],
                ["none", "Nothing. Whoever has the file can guess at the vault password without limit"],
              ] as const
            ).map(([value, label]) => (
              <label key={value} className="check">
                <input
                  type="radio"
                  name={`${id}-kind`}
                  checked={kind === value}
                  onChange={() => {
                    action.clear();
                    setProblem(null);
                    setKind(value);
                  }}
                />
                {label}
              </label>
            ))}
          </fieldset>
        </div>
        <div className="fields">
          {kind === "password" && (
            <>
              <PasswordField label="Password for the backup" kind="new-password" value={password} onChange={setPassword} />
              <PasswordField label="Password for the backup again" kind="new-password" value={repeat} onChange={setRepeat} />
            </>
          )}
          {kind === "phrase" && <PhraseField value={phrase} onChange={setPhrase} />}
          {(problem ?? action.error) && (
            <p className="error" role="alert">
              {problem ?? action.error}
            </p>
          )}
          <div className="actions">
            <button
              type="submit"
              className={action.busy ? "primary full busy" : "primary full"}
              disabled={action.busy || (kind === "password" && !(password && repeat)) || (kind === "phrase" && !phrase.trim())}
            >
              {action.busy ? "Sealing, this takes a while…" : "Save a key backup"}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

const CHOICES = [
  [5, "5 minutes"],
  [15, "15 minutes"],
  [30, "30 minutes"],
  [60, "1 hour"],
  [240, "4 hours"],
  [0, "Never"],
] as const;

function AutoLock({ minutes, onChange }: { minutes: number; onChange: (minutes: number) => void }) {
  const id = useId();
  // A list from an earlier version can have any number in it.
  const choices = CHOICES.some(([value]) => value === minutes) ? CHOICES : [[minutes, `${minutes} minutes`] as const, ...CHOICES];
  return (
    <section className="panel wide line">
      <h2>Automatic lock</h2>
      <div>
        <label htmlFor={id}>Lock this vault when it was not used for</label>
        <select id={id} value={minutes} onChange={(event) => onChange(Number(event.target.value))}>
          {choices.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
    </section>
  );
}
