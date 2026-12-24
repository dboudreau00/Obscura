/**
 * Everything before a vault is open: which one, where it is kept, and the password.
 *
 * What can be done with a place is decided by looking at it. A place that holds a vault is unlocked and an
 * empty one gets a new vault, and the two are never offered side by side: "Create" next to "Unlock" used to be
 * all it took to destroy every key of an existing vault with one click.
 */

import { useCallback, useEffect, useId, useState, type FormEvent, type ReactNode } from "react";

import { Dialog } from "./Dialog.tsx";
import { GoogleButton, GoogleDialog, useGoogle } from "./GoogleSignIn.tsx";
import { Icon } from "./Icon.tsx";
import { LockMark, type LockState } from "./LockMark.tsx";
import { Menu } from "./Menu.tsx";
import { PasswordField } from "./PasswordField.tsx";
import { PhraseField } from "./PhraseField.tsx";
import { StrengthMeter } from "./Reactive.tsx";
import { RestoreBackup } from "./RestoreBackup.tsx";
import { RestoreFromAccount } from "./RestoreFromAccount.tsx";
import { passwordProblem } from "./Security.tsx";
import type { Notify } from "./Toasts.tsx";
import { codeOf, messageOf, useAction } from "./actions.ts";
import type { ServerConfig } from "./api.ts";
import { askPasskey, canUsePasskeys } from "./passkeys.ts";
import type { NewPhrase, Unlocked } from "./protocol.ts";
import { notePhrase } from "./unconfirmedPhrases.ts";
import { vaultClient, type OpenPlace } from "./vaultClient.ts";
import {
  accessTo,
  addVault,
  canPickFolder,
  canStoreInBrowser,
  findLostVaults,
  lastVaultId,
  listVaults,
  onListChanged,
  pickFolder,
  rememberLast,
  removeVault,
  saveFolder,
  updateVault,
  vaultInFolder,
  type VaultEntry,
} from "./vaultList.ts";

/** An unlocked vault, handed to the rest of the console. */
export interface OpenVault extends Unlocked {
  place: OpenPlace;
  /** Null for the one that is only being tried out. */
  entry: VaultEntry | null;
  name: string;
  /** Of a vault that was created just now. */
  phrase?: NewPhrase;
}

export const TRIAL_NAME = "Trial vault";

export function whereIs(entry: VaultEntry | null): string {
  switch (entry?.backend.kind) {
    case "folder":
      return `Folder “${entry.backend.name}” on this computer`;
    case "browser":
      return "In this browser";
    case "drive":
      return `Google Drive, folder “${entry.backend.rootFolderName}”`;
    default:
      return "Only in this tab";
  }
}

export interface LockedViewProps {
  reactive: boolean;
  /** Null when it did not answer. */
  server: ServerConfig | null | "asking";
  /**
   * The vault that was locked a moment ago. Its place is still open in the worker, and for a trial vault that
   * is the only place where it exists.
   */
  resume: Pick<OpenVault, "place" | "entry"> | null;
  notify: Notify;
  onOpen: (vault: OpenVault) => void;
}

export function LockedView({ reactive, server, resume, notify, onOpen }: LockedViewProps) {
  const [vaults, setVaults] = useState(listVaults);
  /** Id of the entry whose door is showing, or "trial". */
  const [selected, setSelected] = useState<string | null>(() => {
    if (resume) return resume.entry?.id ?? "trial";
    const last = lastVaultId();
    return (vaults.find((entry) => entry.id === last) ?? vaults[0])?.id ?? null;
  });
  /** The other half of the page shows where a new vault could be, instead of a door. */
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<VaultEntry | null>(null);
  const [removing, setRemoving] = useState<VaultEntry | null>(null);
  const [mark, setMark] = useState<LockState>("locked");
  /** Where to go once somebody has agreed to lose the trial vault. */
  const [leaving, setLeaving] = useState<string | null>(null);
  const leave = useAction();
  const trial = resume !== null && resume.entry === null && selected === "trial";

  const refresh = useCallback(() => setVaults(listVaults()), []);
  useEffect(() => onListChanged(refresh), [refresh]);
  useEffect(() => {
    void findLostVaults().then(
      (found) => found > 0 && refresh(),
      () => {}, // no storage in this browser, so nothing can be lost in it
    );
  }, [refresh]);

  const select = (id: string, agreed = false) => {
    if (id === selected) return setAdding(false);
    if (trial && !agreed) return setLeaving(id);
    setMark("locked");
    setSelected(id);
    setAdding(false);
  };
  const added = (entry: VaultEntry) => {
    refresh();
    select(entry.id);
  };
  const open = (entry: VaultEntry | null, place: OpenPlace, unlocked: Unlocked, phrase?: NewPhrase) => {
    if (entry) {
      const { vaultId, folderId } = unlocked;
      const { backend } = entry;
      updateVault(entry.id, { vaultId, ...(folderId && backend.kind === "drive" ? { backend: { ...backend, rootFolderId: folderId } } : {}) });
      rememberLast(entry.id);
    }
    // As it is on the list now: another tab may have changed its name or its settings since this page was drawn.
    const known = listVaults().find(({ id }) => id === entry?.id) ?? entry;
    onOpen({ ...unlocked, place, entry: known, name: known?.name ?? TRIAL_NAME, phrase });
  };

  const entry = vaults.find(({ id }) => id === selected) ?? null;
  // The one that was showing is off the list. Another tab may have done that.
  useEffect(() => {
    if (selected !== "trial" && !entry) setSelected(vaults[0]?.id ?? null);
  }, [selected, entry, vaults]);

  const homes = (
    <AddVault
      first={vaults.length === 0}
      server={server === "asking" ? null : server}
      notify={notify}
      onAdded={added}
      onTrial={() => select("trial")}
    />
  );
  /** One vault needs no list where there is little room, unless somebody wants to come back to it. */
  const alone = !adding && vaults.length + (selected === "trial" ? 1 : 0) === 1;
  const choice = (id: string, name: string, where: string) => {
    const current = !adding && id === selected;
    return (
      <li key={id}>
        <button type="button" className="vault" aria-current={current} onClick={() => select(id)}>
          <span>
            <strong>{name}</strong>
            <small>{where}</small>
          </span>
          <Icon name={current ? "check" : "next"} />
        </button>
      </li>
    );
  };

  return (
    <main className="locked" data-state={mark}>
      <header className="brand">
        <LockMark state={mark} size={228} idPrefix="brand" />
        <h1 className="wordmark">Obscura</h1>
      </header>

      {vaults.length === 0 && selected !== "trial" ? (
        <section className="panel first">{homes}</section>
      ) : (
        <div className="panel doors" data-alone={alone}>
          <section className="choice">
            <h2 id="vaults">Vaults</h2>
            <ul className="vaults" aria-labelledby="vaults">
              {vaults.map((one) => choice(one.id, one.name, whereIs(one)))}
              {selected === "trial" && choice("trial", TRIAL_NAME, whereIs(null))}
            </ul>
            <button type="button" className="link add" aria-expanded={adding} onClick={() => setAdding(true)}>
              <Icon name="plus" />
              Add a vault
            </button>
          </section>
          <section className="way-in">
            {adding && homes}
            {!adding && (entry || selected === "trial") && (
              <>
                <header>
                  <h2>{entry?.name ?? TRIAL_NAME}</h2>
                  {entry && (
                    <Menu
                      label={`More about ${entry.name}`}
                      items={[
                        { label: "Rename", run: () => setRenaming(entry) },
                        entry.backend.kind === "browser"
                          ? { label: "Delete vault", danger: true, run: () => setRemoving(entry) }
                          : { label: "Remove from this list", run: () => setRemoving(entry) },
                      ]}
                    >
                      <Icon name="more" />
                    </Menu>
                  )}
                  <p>{whereIs(entry)}</p>
                </header>
                <Door
                  key={selected}
                  entry={entry}
                  resume={resume && (resume.entry?.id ?? "trial") === selected ? resume.place : null}
                  reactive={reactive}
                  server={server}
                  onMark={setMark}
                  onChanged={refresh}
                  onOpen={(place, unlocked, phrase) => open(entry, place, unlocked, phrase)}
                />
              </>
            )}
          </section>
        </div>
      )}

      {leaving && (
        <Dialog
          title="Delete the trial vault?"
          confirm="Delete and go on"
          danger
          action={leave}
          onConfirm={async () => select(leaving, true)}
          onClose={() => {
            setLeaving(null);
            setAdding(false); // back to the vault that was not given up
          }}
        >
          <p>It is only in this tab. Once another vault is open, it is gone with everything in it.</p>
        </Dialog>
      )}
      {renaming && <RenameVault entry={renaming} onDone={refresh} onClose={() => setRenaming(null)} />}
      {removing && (
        <RemoveVault
          entry={removing}
          onDone={() => {
            refresh();
            setAdding(false);
          }}
          onClose={() => setRemoving(null)}
        />
      )}
    </main>
  );
}

// ── choosing a home ───────────────────────────────────────────────────────────

/** Files that systems put into folders by themselves. A folder with only these is an empty one. */
const SYSTEM_FILES = new Set(["desktop.ini", "thumbs.db", ".ds_store"]);

async function contentsOf(folder: FileSystemDirectoryHandle): Promise<"vault" | "empty" | "other"> {
  let other = false;
  for await (const [name, { kind }] of folder.entries()) {
    if (name === "vault.obscura.json" || (name === "d" && kind === "directory")) return "vault";
    if (!SYSTEM_FILES.has(name.toLowerCase())) other = true;
  }
  return other ? "other" : "empty";
}

const SUBFOLDER = "Obscura vault";

function AddVault({
  first,
  server,
  notify,
  onAdded,
  onTrial,
}: {
  first: boolean;
  server: ServerConfig | null;
  notify: LockedViewProps["notify"];
  onAdded: (entry: VaultEntry) => void;
  onTrial: () => void;
}) {
  const action = useAction();
  const inner = useAction();
  /** A folder that was picked and has other things in it. */
  const [crowded, setCrowded] = useState<FileSystemDirectoryHandle | null>(null);
  const [inDrive, setInDrive] = useState(false);

  const addFolder = async (folder: FileSystemDirectoryHandle) => {
    const known = await vaultInFolder(folder);
    if (known) {
      notify(`That folder is on the list already, as “${known.name}”.`);
      onAdded(known);
    } else {
      onAdded(addVault(folder.name, await saveFolder(folder)));
    }
  };

  const chooseFolder = () =>
    action.run(async () => {
      const folder = await pickFolder();
      if (!folder) return;
      if ((await contentsOf(folder)) === "other") setCrowded(folder);
      else await addFolder(folder);
    });

  const inBrowser = () =>
    action.run(async () => {
      onAdded(addVault("My vault", { kind: "browser", directory: `v-${crypto.randomUUID()}` }));
    });

  return (
    <>
      <h2>{first ? "Where should your vault be?" : "Add a vault"}</h2>
      <div className="homes">
        <Home
          name="A folder on this computer"
          about={canPickFolder() ? "The desktop app and your sync tool can use it too." : "Works in Chrome and Edge."}
          disabled={!canPickFolder() || action.busy}
          onClick={() => void chooseFolder()}
        />
        <Home
          name="This browser"
          about={canStoreInBrowser() ? "Only here. Clearing this site's data deletes it." : "Not in this browser."}
          disabled={!canStoreInBrowser() || action.busy}
          onClick={() => void inBrowser()}
        />
        {server?.googleClientId && (
          <Home
            name="Google Drive"
            about="In a folder of its own. It does not see vaults that a sync tool has put there."
            disabled={action.busy}
            onClick={() => setInDrive(true)}
          />
        )}
        <Home
          name="Try it out"
          about="Nothing is kept. It is gone when you close this tab."
          disabled={action.busy}
          onClick={onTrial}
        />
      </div>
      {action.error && (
        <p className="error" role="alert">
          {action.error}
        </p>
      )}
      {inDrive && server?.googleClientId && (
        <DriveFolder clientId={server.googleClientId} onAdded={onAdded} onClose={() => setInDrive(false)} />
      )}
      {crowded && (
        <Dialog
          title={`“${crowded.name}” has other files in it`}
          confirm="Make a folder"
          action={inner}
          onConfirm={async () => addFolder(await crowded.getDirectoryHandle(SUBFOLDER, { create: true }))}
          onClose={() => setCrowded(null)}
        >
          <p>Obscura can make a folder called “{SUBFOLDER}” in it for the vault. Or cancel and choose another folder.</p>
        </Dialog>
      )}
    </>
  );
}

function DriveFolder({ clientId, onAdded, onClose }: { clientId: string; onAdded: (entry: VaultEntry) => void; onClose: () => void }) {
  const [name, setName] = useState("Obscura");
  const id = useId();
  return (
    <GoogleDialog
      clientId={clientId}
      title="A vault in Google Drive"
      disabled={!name.trim()}
      onSignedIn={() => onAdded(addVault("Google Drive", { kind: "drive", rootFolderName: name.trim() }))}
      onClose={onClose}
    >
      <p>
        Obscura asks Google for one permission: to see and change the files that it has made itself. It sees nothing else
        in your Drive.
      </p>
      <label htmlFor={id}>Folder in your Google Drive</label>
      <input id={id} value={name} autoComplete="off" onChange={(event) => setName(event.target.value)} />
    </GoogleDialog>
  );
}

function Home({ name, about, disabled, onClick }: { name: string; about: string; disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" className="home" disabled={disabled} onClick={onClick}>
      <strong>{name}</strong>
      <span>{about}</span>
    </button>
  );
}

// ── the door of one vault ─────────────────────────────────────────────────────

type Look =
  | { state: "looking" }
  | { state: "ask"; request: () => Promise<boolean> }
  | { state: "lost" }
  | { state: "google" }
  | { state: "failed"; message: string }
  | { state: "found"; place: OpenPlace };

interface DoorProps {
  entry: VaultEntry | null;
  /** The place, if the worker has it open already. */
  resume: OpenPlace | null;
  reactive: boolean;
  server: LockedViewProps["server"];
  onMark: (state: LockState) => void;
  onChanged: () => void;
  onOpen: (place: OpenPlace, unlocked: Unlocked, phrase?: NewPhrase) => void;
}

function Door({ entry, resume, reactive, server: answer, onMark, onChanged, onOpen }: DoorProps) {
  const server = answer === "asking" ? null : answer;
  const [look, setLook] = useState<Look>({ state: "looking" });
  const [round, setRound] = useState(0);
  const again = useCallback(() => setRound((current) => current + 1), []);
  const action = useAction();
  const clientId = entry?.backend.kind === "drive" ? (server?.googleClientId ?? null) : null;
  const google = useGoogle(clientId ?? "");
  const id = entry?.id;

  useEffect(() => {
    let current = true;
    const find = async (): Promise<Look> => {
      if (resume && round === 0) {
        try {
          return { state: "found", place: await resume.again() };
        } catch (error) {
          // Another vault was opened in between, so this one is opened like any other.
          if (codeOf(error) !== "other-vault") throw error;
        }
      }
      const access = entry ? await accessTo(entry) : ({ state: "ready", home: { kind: "memory" } } as const);
      if (access.state !== "ready") return access;
      return { state: "found", place: await vaultClient().open(access.home) };
    };
    setLook({ state: "looking" });
    find()
      .catch((error: unknown): Look => ({ state: "failed", message: messageOf(error) }))
      .then((next) => current && setLook(next));
    return () => {
      current = false;
    };
    // The entry itself changes whenever something about it is remembered. Where it leads does not.
  }, [id, round, resume]);

  switch (look.state) {
    case "looking":
      return LOOKING;

    case "ask":
      return (
        <Problem text="After a restart the browser asks before it opens this folder again." action={action}>
          <button
            type="button"
            className="primary"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                if (!(await look.request())) throw new Error("without access to the folder the vault stays closed");
                again();
              })
            }
          >
            Allow access
          </button>
        </Problem>
      );

    case "lost":
      return (
        <Problem text="This browser has forgotten where the folder of this vault is." action={action}>
          <button
            type="button"
            className="primary"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                const folder = await pickFolder();
                if (!folder || !entry) return;
                updateVault(entry.id, { backend: await saveFolder(folder) });
                onChanged();
                again();
              })
            }
          >
            Choose the folder again
          </button>
        </Problem>
      );

    case "google":
      if (answer === "asking") return LOOKING;
      if (!server) {
        return (
          <Problem
            bad
            text="The Obscura server did not answer. Without it nobody can sign in to Google Drive. Reload the page to try again."
          />
        );
      }
      return (
        <Problem
          text={
            clientId
              ? "Sign in to the Google account that this vault is in."
              : "This vault is in Google Drive, which is not set up on this server."
          }
          action={google.action}
        >
          {clientId && (
            <GoogleButton google={google} look="primary" onSignedIn={again}>
              Continue with Google
            </GoogleButton>
          )}
        </Problem>
      );

    case "failed":
      return (
        <Problem text={look.message} bad action={google.action}>
          {clientId && (
            <GoogleButton google={google} otherAccount look="plain" onSignedIn={again}>
              Use another Google account
            </GoogleButton>
          )}
          <button type="button" onClick={again}>
            Try again
          </button>
        </Problem>
      );

    case "found":
      return (
        <Found
          entry={entry}
          place={look.place}
          reactive={reactive}
          server={server}
          clientId={clientId}
          onMark={onMark}
          onAgain={again}
          onOpen={onOpen}
        />
      );
  }
}

const LOOKING = (
  <p className="hint" role="status">
    Looking for the vault…
  </p>
);

function Problem({
  text,
  bad,
  action,
  children,
}: {
  text: string;
  bad?: boolean;
  /** Whatever its buttons do. A failure is shown below them. */
  action?: { error: string | null };
  children?: ReactNode;
}) {
  return (
    <div className="door">
      <p className={bad ? "error" : undefined} role={bad ? "alert" : undefined}>
        {text}
      </p>
      {children && <div className="actions">{children}</div>}
      {action?.error && (
        <p className="error" role="alert">
          {action.error}
        </p>
      )}
    </div>
  );
}

function Found({
  entry,
  place,
  reactive,
  server,
  clientId,
  onMark,
  onAgain,
  onOpen,
}: {
  entry: VaultEntry | null;
  place: OpenPlace;
  reactive: boolean;
  server: ServerConfig | null;
  /** For a vault in Google Drive, when this server knows Google. */
  clientId: string | null;
  onMark: (state: LockState) => void;
  onAgain: () => void;
  onOpen: DoorProps["onOpen"];
}) {
  const { state, vaultId } = place.found;
  const [startOver, setStartOver] = useState(false);
  const [restoring, setRestoring] = useState<"backup" | "account" | null>(null);
  const google = useGoogle(clientId ?? "");
  const known = entry?.vaultId ?? null;

  const restore = (prominent: boolean) => (
    <>
      <button type="button" className={prominent ? "primary" : "link"} onClick={() => setRestoring("backup")}>
        Restore from a key backup
      </button>
      {server && (
        <button type="button" className={prominent ? undefined : "link"} onClick={() => setRestoring("account")}>
          Restore from my account
        </button>
      )}
    </>
  );
  const otherAccount = (look: "plain" | "link") =>
    clientId && (
      <GoogleButton google={google} otherAccount look={look} onSignedIn={onAgain}>
        Use another Google account
      </GoogleButton>
    );
  /** What else can be done here, below the form. Nothing for a trial vault, which is not worth bringing back. */
  const more = entry && (
    <div className="door-more">
      {restore(false)}
      {otherAccount("link")}
      {google.action.error && (
        <p className="error" role="alert">
          {google.action.error}
        </p>
      )}
    </div>
  );
  const dialog = (
    <>
      {restoring === "backup" && <RestoreBackup place={place} onRestored={onAgain} onClose={() => setRestoring(null)} />}
      {restoring === "account" && server && (
        <RestoreFromAccount config={server} place={place} known={known} onRestored={onAgain} onClose={() => setRestoring(null)} />
      )}
    </>
  );

  if (state === "vault") {
    return (
      <>
        {known && known !== vaultId && <p className="notice">This is another vault than the one that was here last time.</p>}
        <Unlock place={place} onMark={onMark} onAgain={onAgain} onOpen={onOpen} />
        {more}
        {dialog}
      </>
    );
  }
  if (state === "newer") {
    return <Problem bad text="This vault was made by a newer version of Obscura. Update this one to open it." />;
  }
  if (state === "damaged") {
    return (
      <>
        <Problem bad text="The vault file is damaged, so the vault cannot be opened. The files in it are still there.">
          {restore(true)}
        </Problem>
        {dialog}
      </>
    );
  }
  if (state === "orphaned") {
    return (
      <>
        <Problem
          bad
          text="There are encrypted files here, but the vault file with their keys is missing. If a sync tool is still at work, wait for it and try again."
        >
          <button type="button" onClick={onAgain}>
            Try again
          </button>
          {restore(true)}
        </Problem>
        {dialog}
      </>
    );
  }
  // Empty, although there was a vault. Creating a new one here is possible, but it must not look like the way
  // back to the old one.
  if (known && !startOver) {
    return (
      <Problem
        bad
        text={
          clientId
            ? "The vault that was here is gone, or it is in another Google account."
            : "The vault that was here is gone. Was the folder replaced, or is a sync tool still at work?"
        }
        action={google.action}
      >
        {otherAccount("plain")}
        <button type="button" onClick={() => setStartOver(true)}>
          Create a new vault here
        </button>
        <button type="button" onClick={onAgain}>
          Try again
        </button>
      </Problem>
    );
  }
  return (
    <>
      <Create place={place} reactive={reactive} onMark={onMark} onAgain={onAgain} onOpen={onOpen} />
      {/* For a vault whose files are on their way here, or whose vault file was the only one that got lost. */}
      {more}
      {dialog}
    </>
  );
}

function Create({
  place,
  reactive,
  onMark,
  onAgain,
  onOpen,
}: {
  place: OpenPlace;
  reactive: boolean;
  onMark: (state: LockState) => void;
  onAgain: () => void;
  onOpen: DoorProps["onOpen"];
}) {
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const wrong = passwordProblem(password, repeat);
    setProblem(wrong);
    if (wrong) return;
    onMark("working");
    const done = await action.run(async () => {
      // Asked while the person is looking at it. A browser that says no is dealt with once the vault is open.
      if (place.found.home === "browser") await navigator.storage.persist?.().catch(() => false);
      try {
        const { phrase, code, fingerprint, ...unlocked } = await place.call("create", { password });
        onOpen(place, unlocked, { phrase, code, fingerprint });
      } catch (error) {
        // Somebody has put a vault here meanwhile. Look again and offer to unlock that one.
        if (codeOf(error) === "vault-exists") onAgain();
        throw error;
      }
    });
    if (!done) onMark("locked");
  };

  return (
    <form className="door" onSubmit={(event) => void submit(event)}>
      <PasswordField label="Password for the new vault" kind="new-password" autoFocus value={password} onChange={setPassword} />
      {reactive && password && <StrengthMeter value={password} />}
      <PasswordField label="The same again" kind="new-password" value={repeat} onChange={setRepeat} />
      {(problem ?? action.error) && (
        <p className="error" role="alert">
          {problem ?? action.error}
        </p>
      )}
      <button type="submit" className={action.busy ? "primary full busy" : "primary full"} disabled={action.busy || !password || !repeat}>
        {action.busy ? "Creating…" : "Create vault"}
      </button>
    </form>
  );
}

function Unlock({
  place,
  onMark,
  onAgain,
  onOpen,
}: {
  place: OpenPlace;
  onMark: (state: LockState) => void;
  onAgain: () => void;
  onOpen: DoorProps["onOpen"];
}) {
  const [way, setWay] = useState<"password" | "phrase">("password");
  const [password, setPassword] = useState("");
  const [phrase, setPhrase] = useState("");
  const action = useAction();

  const attempt = async (open: () => Promise<Unlocked>) => {
    onMark("working");
    await action.run(async () => {
      try {
        onOpen(place, await open());
      } catch (error) {
        // Until the next attempt, or until another vault is chosen.
        onMark(codeOf(error) === "unlock" ? "denied" : "locked");
        // The page has gone to another vault and come back, or another tab did something to this one.
        if (codeOf(error) === "other-vault") onAgain();
        throw error;
      }
    });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void attempt(async () => {
      if (way === "password") return place.call("unlock", { password });
      const unlocked = await place.call("unlockWithPhrase", { phrase });
      // Whoever can type it has it.
      notePhrase(unlocked.vaultId, "confirmed");
      return unlocked;
    });
  };

  const { passkeys, vaultId } = place.found;
  const withPasskey = () =>
    void attempt(async () => place.call("unlockWithPasskey", await askPasskey(vaultId as string, passkeys)));

  return (
    <form className="door" onSubmit={submit}>
      {way === "password" ? (
        <PasswordField label="Password" kind="current-password" autoFocus value={password} onChange={setPassword} />
      ) : (
        <PhraseField value={phrase} onChange={setPhrase} />
      )}
      {action.error && (
        <p className="error" role="alert">
          {action.error}
        </p>
      )}
      <button
        type="submit"
        className={action.busy ? "primary full busy" : "primary full"}
        disabled={action.busy || !(way === "password" ? password : phrase.trim())}
      >
        {action.busy ? (
          "Unlocking…"
        ) : (
          <>
            Unlock
            <Icon name="arrow" />
          </>
        )}
      </button>
      <div className="ways">
        {passkeys.length > 0 && canUsePasskeys() && (
          <button type="button" className="link" disabled={action.busy} onClick={withPasskey}>
            Use a passkey
          </button>
        )}
        <button
          type="button"
          className="link"
          onClick={() => {
            action.clear();
            onMark("locked");
            setWay(way === "password" ? "phrase" : "password");
          }}
        >
          {way === "password" ? "Use the recovery phrase" : "Use the password"}
        </button>
      </div>
    </form>
  );
}

// ── the list itself ───────────────────────────────────────────────────────────

function RenameVault({ entry, onDone, onClose }: { entry: VaultEntry; onDone: () => void; onClose: () => void }) {
  const [name, setName] = useState(entry.name);
  const action = useAction();
  const id = useId();
  return (
    <Dialog
      title="Rename this vault"
      confirm="Rename"
      disabled={!name.trim()}
      action={action}
      onConfirm={async () => {
        updateVault(entry.id, { name: name.trim() });
        onDone();
      }}
      onClose={onClose}
    >
      <label htmlFor={id}>Name</label>
      <input id={id} value={name} autoFocus onChange={(event) => setName(event.target.value)} />
    </Dialog>
  );
}

function RemoveVault({ entry, onDone, onClose }: { entry: VaultEntry; onDone: () => void; onClose: () => void }) {
  const [typed, setTyped] = useState("");
  const action = useAction();
  const id = useId();
  const deletes = entry.backend.kind === "browser";
  return (
    <Dialog
      title={deletes ? `Delete “${entry.name}”?` : `Remove “${entry.name}” from the list?`}
      confirm={deletes ? "Delete vault" : "Remove"}
      danger={deletes}
      disabled={deletes && typed.trim() !== entry.name}
      action={action}
      onConfirm={async () => {
        // The worker lets go of it first. A file that is open cannot be deleted.
        await vaultClient().shut();
        await removeVault(entry);
        onDone();
      }}
      onClose={onClose}
    >
      {deletes ? (
        <>
          <p>
            This vault is only in this browser. Deleting it deletes every file in it, and nobody can bring them back.
            A key backup does not help: it holds keys, not files.
          </p>
          <label htmlFor={id}>Type {entry.name} to delete it</label>
          <input id={id} value={typed} autoComplete="off" autoFocus onChange={(event) => setTyped(event.target.value)} />
        </>
      ) : (
        <p>The vault and its files stay where they are. You can add it again at any time.</p>
      )}
    </Dialog>
  );
}
