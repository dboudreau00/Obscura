/** The account on this server. Optional: a vault works without one. */

import { useCallback, useEffect, useId, useState, type FormEvent, type ReactNode } from "react";

import { Dialog } from "./Dialog.tsx";
import { SAME_AS_VAULT, SignIn, accountPasswordProblem } from "./SignIn.tsx";
import type { Notify } from "./Toasts.tsx";
import { followKeys, rememberCopy, saveCopy } from "./accountCopy.ts";
import { useAction } from "./actions.ts";
import { api, useSession, type Account as AccountInfo, type Activity, type ServerConfig, type SessionInfo } from "./api.ts";
import { formatDate, save, today } from "./format.ts";
import type { OpenPlace } from "./vaultClient.ts";

export interface AccountProps {
  config: ServerConfig;
  place: OpenPlace;
  vaultId: string;
  /** A trial vault is gone with its tab. A copy of its keys would open nothing. */
  trial: boolean;
  notify: Notify;
}

export function Account(props: AccountProps) {
  const session = useSession();
  const { config, place } = props;
  const isVaultPassword = useCallback(async (password: string) => (await place.call("isVaultPassword", { password })).same, [place]);

  if (session && !session.mfaRequired) return <SignedIn {...props} isVaultPassword={isVaultPassword} />;
  return (
    <section className="panel">
      <h2>Account</h2>
      <p>
        An account on this server keeps a copy of the locked keys of a vault. If the vault file is ever lost or damaged,
        you get it back from here. The server never sees your files or the password of the vault, and the vault works
        without an account.
      </p>
      <SignIn config={config} isVaultPassword={isVaultPassword} />
    </section>
  );
}

interface Everything {
  account: AccountInfo;
  copies: Array<{ vaultId: string; updatedAt: string }>;
  sessions: SessionInfo[];
  activity: Activity[];
}

function SignedIn({ place, vaultId, trial, notify, isVaultPassword }: AccountProps & { isVaultPassword: (password: string) => Promise<boolean> }) {
  const [data, setData] = useState<Everything | null>(null);
  const loading = useAction();
  const { run } = loading;

  const refresh = useCallback(async () => {
    const [account, copies, sessions, activity] = await Promise.all([api.account(), api.copies(), api.sessions(), api.activity()]);
    setData({ account, copies, sessions, activity });
  }, []);

  useEffect(() => {
    void run(async () => {
      // The keys may have changed while nobody was signed in. A copy that is there is brought up to date first.
      const exists = !trial && (await api.copies()).some((copy) => copy.vaultId === vaultId);
      if (exists) {
        const problem = await followKeys(place, vaultId, true);
        if (problem) notify(problem, "bad");
      } else rememberCopy(vaultId, false);
      await refresh();
    });
  }, [run, refresh, place, vaultId, trial, notify]);

  if (!data) {
    return (
      <section className="panel">
        <h2>Account</h2>
        {loading.error ? (
          <p className="error" role="alert">
            {loading.error}
          </p>
        ) : (
          <p className="hint">Loading…</p>
        )}
        <div className="actions">
          <button type="button" onClick={() => void api.logout()}>
            Sign out
          </button>
        </div>
      </section>
    );
  }
  const { account, copies, sessions, activity } = data;
  return (
    <>
      <section className="panel">
        <h2>Account</h2>
        <p>
          Signed in as <strong>{account.email}</strong>.
        </p>
        <div className="actions">
          <button type="button" onClick={() => void api.logout()}>
            Sign out
          </button>
        </div>
      </section>
      <Copies place={place} vaultId={vaultId} trial={trial} copies={copies} notify={notify} onChanged={refresh} />
      <TwoFactor account={account} notify={notify} onChanged={refresh} />
      <Password notify={notify} isVaultPassword={isVaultPassword} onChanged={refresh} />
      <Sessions sessions={sessions} notify={notify} onChanged={refresh} />
      <ActivityList activity={activity} />
      <YourData email={account.email} notify={notify} />
    </>
  );
}

function Failure({ of }: { of: { error: string | null } }) {
  return of.error ? (
    <p className="error" role="alert">
      {of.error}
    </p>
  ) : null;
}

const shortId = (vaultId: string): string => `Vault ending in ${vaultId.slice(-4)}`;

function Copies({
  place,
  vaultId,
  trial,
  copies,
  notify,
  onChanged,
}: Pick<AccountProps, "place" | "vaultId" | "trial" | "notify"> & { copies: Everything["copies"]; onChanged: () => Promise<void> }) {
  const [removing, setRemoving] = useState<string | null>(null);
  const action = useAction();
  const mine = copies.find((copy) => copy.vaultId === vaultId);
  const others = copies.filter((copy) => copy.vaultId !== vaultId);

  return (
    <section className="panel">
      <h2>Copy of the keys</h2>
      <p>
        {mine
          ? `The account has a copy of the locked keys of this vault, from ${formatDate(mine.updatedAt)}. It follows every change of the password, the phrase and the passkeys.`
          : trial
            ? "A trial vault is gone when this tab is closed, so there is nothing to keep a copy of."
            : "The account has no copy of the keys of this vault yet."}
      </p>
      {!trial && (
        <div className="actions">
          {mine ? (
            <button type="button" onClick={() => setRemoving(vaultId)}>
              Remove the copy
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await saveCopy(place, vaultId);
                  await onChanged();
                  notify("Copy saved.", "good");
                })
              }
            >
              Keep a copy
            </button>
          )}
        </div>
      )}
      {!removing && <Failure of={action} />}
      {others.length > 0 && (
        <>
          <h3>Other vaults</h3>
          <ul className="entries plain">
            {others.map((copy) => (
              <li key={copy.vaultId}>
                <span className="name">
                  <span className="label">{shortId(copy.vaultId)}</span>
                </span>
                <span className="details">
                  <span>{formatDate(copy.updatedAt)}</span>
                </span>
                <span className="row-actions">
                  <button type="button" className="quiet bad" onClick={() => setRemoving(copy.vaultId)}>
                    Remove
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {removing && (
        <Dialog
          title={removing === vaultId ? "Remove the copy of this vault's keys?" : `Remove the copy for “${shortId(removing)}”?`}
          confirm="Remove the copy"
          danger
          action={action}
          onConfirm={async () => {
            await api.removeCopy(removing);
            rememberCopy(removing, false);
            await onChanged();
          }}
          onClose={() => setRemoving(null)}
        >
          <p>The vault itself is not affected. If its vault file is lost, the account can no longer bring it back.</p>
        </Dialog>
      )}
    </section>
  );
}

// ── two-factor ────────────────────────────────────────────────────────────────

function TwoFactor({ account, notify, onChanged }: { account: AccountInfo; notify: Notify; onChanged: () => Promise<void> }) {
  const [setup, setSetup] = useState<{ challengeId: string; secretBase32: string; provisioningUri: string } | null>(null);
  const [asking, setAsking] = useState<"off" | "codes" | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState("");
  const action = useAction();
  const id = useId();

  const close = () => {
    setSetup(null);
    setAsking(null);
    setCode("");
  };
  const field = (label: string) => (
    <>
      <label htmlFor={id}>{label}</label>
      <input id={id} value={code} autoFocus autoComplete="one-time-code" onChange={(event) => setCode(event.target.value)} />
    </>
  );

  return (
    <section className="panel">
      <h2>Two-factor</h2>
      <p>
        {account.totpEnabled
          ? `On. Signing in takes a code from your authenticator app. ${account.backupCodesLeft} backup codes are left for the day you do not have it.`
          : "Off. With it, signing in takes a code from an authenticator app as well as the password. It protects the account, not the files in the vault."}
      </p>
      <div className="actions">
        {account.totpEnabled ? (
          <>
            <button type="button" onClick={() => setAsking("codes")}>
              New backup codes
            </button>
            <button type="button" onClick={() => setAsking("off")}>
              Turn off
            </button>
          </>
        ) : (
          <button type="button" disabled={action.busy} onClick={() => void action.run(async () => setSetup(await api.startTotp()))}>
            Turn on
          </button>
        )}
      </div>
      {!setup && !asking && <Failure of={action} />}
      {codes && <BackupCodes codes={codes} onClose={() => setCodes(null)} />}

      {setup && (
        <Dialog
          title="Turn on two-factor"
          confirm="Turn on"
          disabled={!code.trim()}
          action={action}
          onConfirm={async () => {
            setCodes((await api.confirmTotp(setup.challengeId, code)).backupCodes);
            notify("Two-factor is on.", "good");
            await onChanged();
          }}
          onClose={close}
        >
          <p>
            Enter this key in your authenticator app, as a key that is based on time. On a phone you can{" "}
            <a href={setup.provisioningUri}>open it in the app</a>.
          </p>
          <p className="code">{setup.secretBase32.match(/.{1,4}/g)?.join(" ")}</p>
          {field("Code that the app shows")}
        </Dialog>
      )}
      {asking && (
        <Dialog
          title={asking === "off" ? "Turn off two-factor?" : "Make new backup codes?"}
          confirm={asking === "off" ? "Turn off" : "Make new codes"}
          danger={asking === "off"}
          disabled={!code.trim()}
          action={action}
          onConfirm={async () => {
            if (asking === "off") {
              await api.stopTotp(code);
              setCodes(null);
              notify("Two-factor is off.");
            } else {
              setCodes((await api.newBackupCodes(code)).backupCodes);
            }
            await onChanged();
          }}
          onClose={close}
        >
          {asking === "codes" && <p>The codes you have now stop working.</p>}
          {field("Code from the app, or a backup code")}
        </Dialog>
      )}
    </section>
  );
}

function BackupCodes({ codes, onClose }: { codes: string[]; onClose: () => void }) {
  return (
    <div className="notice" role="status">
      <strong>Your backup codes. They are shown this one time.</strong>
      <p>Each of them works once, instead of a code from the app. Without the app and without these, the account is closed for good.</p>
      <ul className="codes">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="actions">
        <button
          type="button"
          onClick={() => save(new Blob([`Obscura backup codes, ${today()}\n\n${codes.join("\n")}\n`], { type: "text/plain" }), "obscura-backup-codes.txt")}
        >
          Save as a file
        </button>
        <button type="button" onClick={onClose}>
          I have them
        </button>
      </div>
    </div>
  );
}

// ── password, sessions, activity ──────────────────────────────────────────────

function Password({
  notify,
  isVaultPassword,
  onChanged,
}: {
  notify: Notify;
  isVaultPassword: (password: string) => Promise<boolean>;
  onChanged: () => Promise<void>;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();
  const id = useId();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const wrong = accountPasswordProblem(next, repeat);
    setProblem(wrong);
    if (wrong) return;
    void action.run(async () => {
      if (await isVaultPassword(next)) return setProblem(SAME_AS_VAULT);
      await api.changePassword(current, next);
      for (const clear of [setCurrent, setNext, setRepeat]) clear("");
      notify("Password of the account changed. Everybody else who was signed in has been signed out.", "good");
      await onChanged();
    });
  };
  const field = (name: string, label: string, value: string, set: (value: string) => void, kind: "current-password" | "new-password"): ReactNode => (
    <>
      <label htmlFor={`${id}-${name}`}>{label}</label>
      <input id={`${id}-${name}`} type="password" autoComplete={kind} value={value} onChange={(event) => set(event.target.value)} />
    </>
  );

  return (
    <section className="panel">
      <h2>Password of the account</h2>
      <form className="fields" onSubmit={submit}>
        {field("current", "Current password", current, setCurrent, "current-password")}
        {field("next", "New password", next, setNext, "new-password")}
        {field("repeat", "New password again", repeat, setRepeat, "new-password")}
        {problem && (
          <p className="error" role="alert">
            {problem}
          </p>
        )}
        <Failure of={action} />
        <div className="actions">
          <button type="submit" disabled={action.busy || !current || !next || !repeat}>
            Change password
          </button>
        </div>
      </form>
    </section>
  );
}

function Sessions({ sessions, notify, onChanged }: { sessions: SessionInfo[]; notify: Notify; onChanged: () => Promise<void> }) {
  const action = useAction();
  return (
    <section className="panel">
      <h2>Where you are signed in</h2>
      <ul className="entries plain">
        {sessions.map((session) => (
          <li key={session.id}>
            <span className="name">
              <span className="label">
                {session.agent ?? "A program"}
                {session.current ? ", this one" : ""}
              </span>
            </span>
            <span className="details">
              {session.clientHint && <span>{session.clientHint}</span>}
              <span>since {formatDate(session.signedInAt)}</span>
            </span>
            {!session.current && (
              <span className="row-actions">
                <button
                  type="button"
                  className="quiet bad"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      await api.endSession(session.id);
                      await onChanged();
                    })
                  }
                >
                  Sign out
                </button>
              </span>
            )}
          </li>
        ))}
      </ul>
      {sessions.length > 1 && (
        <div className="actions">
          <button
            type="button"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                await api.endOtherSessions();
                await onChanged();
                notify("Signed out everywhere else.", "good");
              })
            }
          >
            Sign out everywhere else
          </button>
        </div>
      )}
      <Failure of={action} />
    </section>
  );
}

/** What the server writes down, in words. An event that is not in here is shown as it is. */
const EVENTS: Record<string, string> = {
  "account.create": "Account created",
  "account.export": "Data downloaded",
  "auth.login": "Signed in",
  "auth.logout": "Signed out",
  "auth.password_change": "Password changed",
  "auth.refresh_reuse": "A sign-in was used from two places and ended",
  "auth.sessions_end": "Other sign-ins ended",
  "keywraps.delete": "Copy of keys removed",
  "keywraps.read": "Copy of keys read",
  "keywraps.write": "Copy of keys saved",
  "passkey.login": "Signed in with a passkey",
  "passkey.register": "Passkey added",
  "passkey.revoke": "Passkey removed",
  "totp.backup_code": "Backup code used",
  "totp.disable": "Two-factor turned off",
  "totp.enable": "Two-factor turned on",
  "totp.new_backup_codes": "New backup codes",
  "totp.verify": "Code entered",
};

function ActivityList({ activity }: { activity: Activity[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? activity : activity.slice(0, 8);
  return (
    <section className="panel">
      <h2>Activity</h2>
      <ul className="entries plain">
        {shown.map((entry, index) => (
          <li key={`${entry.created_at}-${index}`}>
            <span className="name">
              <span className="label">
                {EVENTS[entry.event] ?? entry.event}
                {entry.outcome === "failure" && <strong className="failed"> failed</strong>}
              </span>
            </span>
            <span className="details">
              {entry.client_hint && <span>{entry.client_hint}</span>}
              <span>{new Date(entry.created_at.includes("T") ? entry.created_at : `${entry.created_at.replace(" ", "T")}Z`).toLocaleString()}</span>
            </span>
          </li>
        ))}
      </ul>
      {activity.length > shown.length && (
        <div className="actions">
          <button type="button" onClick={() => setAll(true)}>
            Show all {activity.length}
          </button>
        </div>
      )}
    </section>
  );
}

function YourData({ email, notify }: { email: string; notify: Notify }) {
  const [deleting, setDeleting] = useState(false);
  const [typed, setTyped] = useState("");
  const action = useAction();
  const id = useId();
  return (
    <section className="panel">
      <h2>What the server has</h2>
      <p>You can download everything the server knows about you, and delete the account with all of it.</p>
      <div className="actions">
        <button
          type="button"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () =>
              save(new Blob([JSON.stringify(await api.everything(), null, 2)], { type: "application/json" }), `obscura-account-${today()}.json`),
            )
          }
        >
          Download
        </button>
        <button type="button" onClick={() => setDeleting(true)}>
          Delete the account
        </button>
      </div>
      {!deleting && <Failure of={action} />}
      {deleting && (
        <Dialog
          title="Delete the account?"
          confirm="Delete the account"
          danger
          disabled={typed.trim().toLowerCase() !== email}
          action={action}
          onConfirm={async () => {
            await api.deleteAccount();
            notify("The account is deleted. Your vault is not affected.", "good");
          }}
          onClose={() => setDeleting(false)}
        >
          <p>
            Everything the server has about you goes, with the copies of the keys. Your vaults and the files in them stay
            where they are and open as before.
          </p>
          <label htmlFor={id}>Type {email} to delete it</label>
          <input id={id} value={typed} autoFocus autoComplete="off" onChange={(event) => setTyped(event.target.value)} />
        </Dialog>
      )}
    </section>
  );
}
