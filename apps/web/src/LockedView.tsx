/**
 * Everything before a vault is open: which one, where it is kept, and the password.
 *
 * What can be done with a place is decided by looking at it. A place that holds a vault is unlocked and an
 * empty one gets a new vault, and the two are never offered side by side: "Create" next to "Unlock" used to be
 * all it took to destroy every key of an existing vault with one click.
 */

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import { Dialog } from "./Dialog.tsx";
import { LockMark, type LockState } from "./LockMark.tsx";
import { Menu } from "./Menu.tsx";
import { PhraseField } from "./PhraseField.tsx";
import { StrengthMeter } from "./Reactive.tsx";
import { RestoreBackup } from "./RestoreBackup.tsx";
import { RestoreFromAccount } from "./RestoreFromAccount.tsx";
import { passwordProblem } from "./Security.tsx";
import type { Notify } from "./Toasts.tsx";
import { codeOf, messageOf, useAction, type Action } from "./actions.ts";
import type { ServerConfig } from "./api.ts";
import { signInWithGoogle, type GoogleSignIn } from "./google.ts";
import { askPasskey, canUsePasskeys } from "./passkeys.ts";
import type { NewPhrase, Unlocked } from "./protocol.ts";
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
  server: ServerConfig | null;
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
    const known = listVaults();
    return (known.find((entry) => entry.id === last) ?? (known.length === 1 ? known[0] : undefined))?.id ?? null;
  });
  const [adding, setAdding] = useState(vaults.length === 0);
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
    if (id === selected) return;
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

  return (
    <main className="locked">
      <header className="brand">
        <LockMark state={mark} size={84} idPrefix="brand" />
        <h1 className="wordmark">Obscura</h1>
      </header>

      {vaults.length > 0 && (
        <ul className="vaults" aria-label="Vaults">
          {vaults.map((entry) => (
            <li key={entry.id} className={entry.id === selected ? "panel selected" : "panel"}>
              <div className="vault-row">
                <button
                  type="button"
                  className="vault-name"
                  aria-expanded={entry.id === selected}
                  onClick={() => select(entry.id)}
                >
                  <strong>{entry.name}</strong>
                  <span>{whereIs(entry)}</span>
                </button>
                <Menu
                  label={`More about ${entry.name}`}
                  items={[
                    { label: "Rename", run: () => setRenaming(entry) },
                    entry.backend.kind === "browser"
                      ? { label: "Delete vault", danger: true, run: () => setRemoving(entry) }
                      : { label: "Remove from this list", run: () => setRemoving(entry) },
                  ]}
                >
                  <span aria-hidden>⋯</span>
                </Menu>
              </div>
              {entry.id === selected && (
                <Door
                  entry={entry}
                  resume={resume?.entry?.id === entry.id ? resume.place : null}
                  reactive={reactive}
                  server={server}
                  onMark={setMark}
                  onChanged={refresh}
                  onOpen={(place, unlocked, phrase) => open(entry, place, unlocked, phrase)}
                />
              )}
            </li>
          ))}
        </ul>
      )}

      {selected === "trial" && (
        <section className="panel selected">
          <div className="vault-row">
            <div className="vault-name">
              <strong>{TRIAL_NAME}</strong>
              <span>{whereIs(null)}</span>
            </div>
          </div>
          <Door
            entry={null}
            resume={resume && !resume.entry ? resume.place : null}
            reactive={reactive}
            server={server}
            onMark={setMark}
            onChanged={refresh}
            onOpen={(place, unlocked, phrase) => open(null, place, unlocked, phrase)}
          />
        </section>
      )}

      {adding ? (
        <AddVault
          first={vaults.length === 0}
          server={server}
          notify={notify}
          onAdded={added}
          onTrial={() => select("trial")}
        />
      ) : (
        <button type="button" className="ghost wide" onClick={() => setAdding(true)}>
          Add a vault
        </button>
      )}

      {leaving && (
        <Dialog
          title="Delete the trial vault?"
          confirm="Delete and go on"
          danger
          action={leave}
          onConfirm={async () => select(leaving, true)}
          onClose={() => setLeaving(null)}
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
            if (selected === removing.id) setSelected(null);
            if (listVaults().length === 0) setAdding(true);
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
    <section className="panel">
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
    </section>
  );
}

function DriveFolder({ clientId, onAdded, onClose }: { clientId: string; onAdded: (entry: VaultEntry) => void; onClose: () => void }) {
  const [name, setName] = useState("Obscura");
  const action = useAction();
  const google = useGoogle(clientId);
  const id = useId();
  return (
    <Dialog
      title="A vault in Google Drive"
      confirm={action.busy ? "Waiting for Google…" : "Continue with Google"}
      disabled={!name.trim()}
      action={action}
      onConfirm={async () => {
        await google.signIn();
        onAdded(addVault("Google Drive", { kind: "drive", rootFolderName: name.trim() }));
      }}
      onStop={google.cancel}
      onClose={onClose}
    >
      <p>
        Obscura asks Google for one permission: to see and change the files that it has made itself. It sees nothing else
        in your Drive.
      </p>
      <label htmlFor={id}>Folder in your Google Drive</label>
      <input id={id} value={name} autoComplete="off" onChange={(event) => setName(event.target.value)} />
    </Dialog>
  );
}

/** One attempt to sign in at a time. A second one replaces the first, whose window may be long gone. */
function useGoogle(clientId: string): { signIn: (otherAccount?: boolean) => Promise<string>; cancel: () => void } {
  const running = useRef<GoogleSignIn | null>(null);
  useEffect(() => () => running.current?.cancel(), []);
  return {
    signIn: async (otherAccount = false) => {
      running.current?.cancel();
      running.current = signInWithGoogle(clientId, { otherAccount });
      return running.current.token;
    },
    cancel: () => running.current?.cancel(),
  };
}

/**
 * The button that opens Google's window. Nobody can tell from here whether that window is still open, so there is a
 * way out next to it for as long as it takes.
 */
function GoogleButton({
  clientId,
  action,
  otherAccount = false,
  look,
  children,
  onSignedIn,
}: {
  clientId: string;
  action: Action;
  otherAccount?: boolean;
  look: "primary" | "ghost" | "link";
  children: string;
  onSignedIn: () => void;
}) {
  const google = useGoogle(clientId);
  return (
    <>
      <button
        type="button"
        className={look}
        disabled={action.busy}
        onClick={() =>
          void action.run(async () => {
            await google.signIn(otherAccount);
            onSignedIn();
          })
        }
      >
        {action.busy ? "Waiting for Google…" : children}
      </button>
      {action.busy && (
        <button type="button" className={look === "link" ? "link" : "ghost"} onClick={google.cancel}>
          Cancel
        </button>
      )}
    </>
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
  server: ServerConfig | null;
  onMark: (state: LockState) => void;
  onChanged: () => void;
  onOpen: (place: OpenPlace, unlocked: Unlocked, phrase?: NewPhrase) => void;
}

function Door({ entry, resume, reactive, server, onMark, onChanged, onOpen }: DoorProps) {
  const [look, setLook] = useState<Look>({ state: "looking" });
  const [round, setRound] = useState(0);
  const again = useCallback(() => setRound((current) => current + 1), []);
  const action = useAction();
  const clientId = entry?.backend.kind === "drive" ? (server?.googleClientId ?? null) : null;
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
      return (
        <p className="hint" role="status">
          Looking for the vault…
        </p>
      );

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
      return (
        <Problem
          text={
            clientId
              ? "Sign in to the Google account that this vault is in."
              : "This vault is in Google Drive, which is not set up on this server."
          }
          action={action}
        >
          {clientId && (
            <GoogleButton clientId={clientId} action={action} look="primary" onSignedIn={again}>
              Continue with Google
            </GoogleButton>
          )}
        </Problem>
      );

    case "failed":
      return (
        <Problem text={look.message} bad action={action}>
          {clientId && (
            <GoogleButton clientId={clientId} action={action} otherAccount look="ghost" onSignedIn={again}>
              Use another Google account
            </GoogleButton>
          )}
          <button type="button" className="ghost" onClick={again}>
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

function Problem({
  text,
  bad,
  action,
  children,
}: {
  text: string;
  bad?: boolean;
  action: { error: string | null };
  children?: ReactNode;
}) {
  return (
    <div className="door">
      <p className={bad ? "error" : undefined} role={bad ? "alert" : undefined}>
        {text}
      </p>
      {children && <div className="actions">{children}</div>}
      {action.error && (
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
  const action = useAction();
  const [startOver, setStartOver] = useState(false);
  const [restoring, setRestoring] = useState<"backup" | "account" | null>(null);
  const known = entry?.vaultId ?? null;

  const restore = (prominent: boolean) => (
    <>
      <button type="button" className={prominent ? "primary" : "link"} onClick={() => setRestoring("backup")}>
        Restore from a key backup
      </button>
      {server && (
        <button type="button" className={prominent ? "ghost" : "link"} onClick={() => setRestoring("account")}>
          Restore from my account
        </button>
      )}
    </>
  );
  const otherAccount = (look: "ghost" | "link") =>
    clientId && (
      <GoogleButton clientId={clientId} action={action} otherAccount look={look} onSignedIn={onAgain}>
        Use another Google account
      </GoogleButton>
    );
  /** What else can be done here, below the form. */
  const more = (
    <div className="door-more">
      {restore(false)}
      {otherAccount("link")}
      {action.error && (
        <p className="error" role="alert">
          {action.error}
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
    return <Problem bad text="This vault was made by a newer version of Obscura. Update this one to open it." action={action} />;
  }
  if (state === "damaged") {
    return (
      <Problem
        bad
        text="The vault file is damaged, so the vault cannot be opened. The files in it are still there."
        action={action}
      >
        {restore(true)}
        {dialog}
      </Problem>
    );
  }
  if (state === "orphaned") {
    return (
      <Problem
        bad
        text="There are encrypted files here, but the vault file with their keys is missing. If a sync tool is still at work, wait for it and try again."
        action={action}
      >
        <button type="button" className="ghost" onClick={onAgain}>
          Try again
        </button>
        {restore(true)}
        {dialog}
      </Problem>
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
        action={action}
      >
        {otherAccount("ghost")}
        <button type="button" className="ghost" onClick={() => setStartOver(true)}>
          Create a new vault here
        </button>
        <button type="button" className="ghost" onClick={onAgain}>
          Try again
        </button>
      </Problem>
    );
  }
  return (
    <>
      <Create place={place} reactive={reactive} onMark={onMark} onAgain={onAgain} onOpen={onOpen} />
      {/* For a vault whose files are on their way here, or whose vault file was the only one that got lost. */}
      {entry && more}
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
  const id = useId();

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
      <label htmlFor={`${id}-new`}>Password for the new vault</label>
      <input
        id={`${id}-new`}
        type="password"
        autoComplete="new-password"
        autoFocus
        value={password}
        onChange={(event) => setPassword(event.target.value)}
      />
      {reactive && password && <StrengthMeter value={password} />}
      <label htmlFor={`${id}-repeat`}>The same again</label>
      <input
        id={`${id}-repeat`}
        type="password"
        autoComplete="new-password"
        value={repeat}
        onChange={(event) => setRepeat(event.target.value)}
      />
      {(problem ?? action.error) && (
        <p className="error" role="alert">
          {problem ?? action.error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={action.busy || !password || !repeat}>
          {action.busy ? "Creating…" : "Create vault"}
        </button>
      </div>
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
  const id = useId();

  const attempt = async (open: () => Promise<Unlocked>) => {
    onMark("working");
    const done = await action.run(async () => {
      try {
        onOpen(place, await open());
      } catch (error) {
        if (codeOf(error) === "unlock") {
          onMark("denied");
          window.setTimeout(() => onMark("locked"), 700);
        }
        // The page has gone to another vault and come back, or another tab did something to this one.
        if (codeOf(error) === "other-vault") onAgain();
        throw error;
      }
    });
    if (!done) onMark("locked");
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void attempt(() =>
      way === "password" ? place.call("unlock", { password }) : place.call("unlockWithPhrase", { phrase }),
    );
  };

  const { passkeys, vaultId } = place.found;
  const withPasskey = () =>
    void attempt(async () => place.call("unlockWithPasskey", await askPasskey(vaultId as string, passkeys)));

  return (
    <form className="door" onSubmit={submit}>
      {way === "password" ? (
        <>
          <label htmlFor={`${id}-password`}>Password</label>
          <input
            id={`${id}-password`}
            type="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </>
      ) : (
        <PhraseField value={phrase} onChange={setPhrase} />
      )}
      {action.error && (
        <p className="error" role="alert">
          {action.error}
        </p>
      )}
      <div className="actions">
        <button
          type="button"
          className="link"
          onClick={() => {
            action.clear();
            setWay(way === "password" ? "phrase" : "password");
          }}
        >
          {way === "password" ? "Use the recovery phrase" : "Use the password"}
        </button>
        {passkeys.length > 0 && canUsePasskeys() && (
          <button type="button" disabled={action.busy} onClick={withPasskey}>
            Use a passkey
          </button>
        )}
        <button type="submit" className="primary" disabled={action.busy || !(way === "password" ? password : phrase.trim())}>
          {action.busy ? "Unlocking…" : "Unlock"}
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
