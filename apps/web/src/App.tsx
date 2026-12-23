import { useCallback, useEffect, useMemo, useState } from "react";

import type { BucketDefinition } from "@obscura/crypto-core";

import { ApiError, api, passkeyPrf, restoreSession, setSession } from "./api.ts";
import { BucketsPanel } from "./BucketsPanel.tsx";
import { ImportPanel } from "./ImportPanel.tsx";
import { Info } from "./Info.tsx";
import { LockMark, type LockState } from "./LockMark.tsx";
import { MaintenancePanel } from "./MaintenancePanel.tsx";
import { RecoveryPhrase } from "./RecoveryPhrase.tsx";
import { Splash } from "./Splash.tsx";
import { Toasts, useToasts } from "./Toasts.tsx";
import {
  backendConfigFor,
  loadActiveBucketId,
  loadRegistry,
  saveActiveBucketId,
  saveRegistry,
} from "./bucketStore.ts";
import { Crossfade, ReactiveToggle, StrengthMeter, useReactiveUI, useRipple } from "./Reactive.tsx";
import { vaultClient, type DirEntry, type MigrateRecord } from "./vaultClient.ts";
import "./styles.css";

type BackendKind = "memory" | "drive";
type Tab = "files" | "import" | "migrate" | "maintenance" | "security";

const TABS: { id: Tab; label: string }[] = [
  { id: "files", label: "Files" },
  { id: "import", label: "Import" },
  { id: "migrate", label: "Encrypt existing Drive files" },
  { id: "maintenance", label: "Trash, keys & integrity" },
  { id: "security", label: "Account" },
];

export function App() {
  const client = useMemo(() => vaultClient(), []);
  const { toasts, notify, dismiss } = useToasts();

  const [booting, setBooting] = useState(true);
  const [backend, setBackend] = useState<BackendKind>("memory");
  const [driveToken, setDriveToken] = useState("");
  const [activeBucket, setActiveBucket] = useState<BucketDefinition | null>(null);
  const [password, setPassword] = useState("");
  const [phrase, setPhrase] = useState("");
  const [unlockMode, setUnlockMode] = useState<"password" | "phrase">("password");
  const [vaultId, setVaultId] = useState<string | null>(null);
  const [reveal, setReveal] = useState<
    { phrase: string; code: string; fingerprint: string; rotated?: boolean } | null
  >(null);
  const [status, setStatus] = useState("No vault open.");
  const [busy, setBusy] = useState(false);
  const [denied, setDenied] = useState(false);
  const [tab, setTab] = useState<Tab>("files");
  /** Bumped whenever the bucket registry is written, so BucketsPanel re-reads it. */
  const [registryRevision, setRegistryRevision] = useState(0);
  /** The optional high-motion interface. Presentation only — it touches no vault state. */
  const [reactive, setReactive] = useReactiveUI();
  const rippleFrom = useRipple(reactive);

  useEffect(() => {
    restoreSession();
    const remembered = loadActiveBucketId();
    if (remembered) {
      try {
        setActiveBucket(loadRegistry().get(remembered));
      } catch {
        // The bucket was forgotten on another tab. Not worth surfacing — the user picks one again.
        saveActiveBucketId(null);
      }
    }
    // The splash covers the worker booting and the first Argon2 module load. Long enough to see
    // the lock seat itself, short enough that nobody waiting on it notices.
    const timer = window.setTimeout(() => setBooting(false), 1150);
    return () => window.clearTimeout(timer);
  }, []);

  /** The lock in the masthead is the app's state indicator, not an illustration. */
  const lockState: LockState = denied ? "denied" : busy ? "working" : vaultId ? "unlocked" : "locked";

  const run = useCallback(
    async (label: string, task: () => Promise<void>) => {
      setBusy(true);
      setDenied(false);
      setStatus(`${label}…`);
      try {
        await task();
      } catch (error) {
        const message = error instanceof Error ? error.message : "Something went wrong.";
        setStatus(message);
        notify(message, "bad");
        setDenied(true);
        window.setTimeout(() => setDenied(false), 700);
      } finally {
        setBusy(false);
      }
    },
    [notify],
  );

  const applyBackend = () =>
    run("Configuring storage", async () => {
      await client.configureBackend(
        backend === "drive" ? { kind: "drive", accessToken: driveToken } : { kind: "memory" },
      );
      setVaultId(null);
      setActiveBucket(null);
      saveActiveBucketId(null);
      const message =
        backend === "drive"
          ? "Connected to Google Drive. Create or unlock a vault."
          : "Using in-browser storage. Nothing leaves this tab.";
      setStatus(message);
      notify(message, "good");
    });

  /**
   * Switch buckets.
   *
   * Locks first, always. Pointing a still-unlocked vault at a different bucket's storage would
   * write objects encrypted under the wrong key into the wrong folder — recoverable only if you
   * still know which key went where, which by then you do not.
   */
  const openBucket = (bucket: BucketDefinition) =>
    run(`Opening ${bucket.name}`, async () => {
      await client.lock();
      setVaultId(null);
      await client.configureBackend(backendConfigFor(bucket, driveToken));
      setActiveBucket(bucket);
      saveActiveBucketId(bucket.id);
      setStatus(
        `Bucket “${bucket.name}” selected. ${
          bucket.vaultId ? "Unlock it below." : "Create its vault below."
        }`,
      );
    });

  /** Record which vault a bucket points at, so the next session knows it has one. */
  const rememberVault = (id: string) => {
    if (!activeBucket) return;
    const registry = loadRegistry();
    registry.update(activeBucket.id, { vaultId: id });
    saveRegistry(registry);
    setActiveBucket(registry.get(activeBucket.id));
    setRegistryRevision((current) => current + 1);
  };

  const createVault = () =>
    run("Creating vault", async () => {
      const created = await client.createVault(password);
      setVaultId(created.vaultId);
      rememberVault(created.vaultId);
      setReveal({
        phrase: created.recoveryPhrase,
        code: created.recoveryCode,
        fingerprint: created.fingerprint,
      });
      setStatus(`Vault ${created.vaultId} created.`);
      setPassword("");
    });

  const unlockVault = () =>
    run("Unlocking", async () => {
      const opened =
        unlockMode === "phrase"
          ? await client.unlockWithPhrase(phrase)
          : await client.unlock(password);
      setVaultId(opened.vaultId);
      rememberVault(opened.vaultId);
      setStatus(`Vault ${opened.vaultId} unlocked.`);
      setPassword("");
      setPhrase("");
      notify("Vault unlocked.", "good");
    });

  const lockVault = () =>
    run("Locking", async () => {
      await client.lock();
      setVaultId(null);
      setStatus("Vault locked. The key has been wiped from memory.");
      notify("Locked. The key is gone from memory.", "good");
    });

  const canSubmit = unlockMode === "phrase" ? phrase.trim().length > 0 : password.length > 0;

  return (
    <>
      {booting && <Splash />}

      {/* Ripples are delegated from the shell, so every button inside gets them from one wiring
          point rather than each one being rewritten. */}
      <div className="shell" onPointerDown={rippleFrom}>
        <header className="masthead">
          <LockMark state={lockState} size={54} idPrefix="head" title="Obscura" />
          <div>
            <h1 className="wordmark">Obscura</h1>
            <p className="tagline">
              Encrypted in this tab before upload. Google stores opaque blobs with opaque names.
            </p>
          </div>
          <div className="spacer" />
          <ReactiveToggle on={reactive} onChange={setReactive} />
          {vaultId && (
            <button className="ghost" onClick={() => void lockVault()} disabled={busy}>
              Lock
            </button>
          )}
        </header>

        <section className="panel">
          <h2>
            <span className="step">1</span> Storage
            <Info title="Where the ciphertext goes" label="about storage">
              <p>
                <strong>In-browser</strong> keeps everything in this tab's memory — good for trying
                the app, gone when you close it.
              </p>
              <p>
                <strong>Google Drive</strong> uses the <code>drive.file</code> scope, which grants
                access only to files this app creates plus files you explicitly pick. It cannot see
                the rest of your Drive, and it is not a scope that needs Google's annual security
                assessment.
              </p>
            </Info>
          </h2>
          <div className="row">
            <select value={backend} onChange={(e) => setBackend(e.target.value as BackendKind)}>
              <option value="memory">In-browser (nothing leaves this tab)</option>
              <option value="drive">Google Drive</option>
            </select>
            <button onClick={() => void applyBackend()} disabled={busy}>
              Use this
            </button>
          </div>
          {backend === "drive" && (
            <>
              <input
                type="password"
                placeholder="Google OAuth access token (scope: drive.file)"
                value={driveToken}
                onChange={(e) => setDriveToken(e.target.value)}
              />
              <p className="hint">
                Paste a token with the <code>drive.file</code> scope.
              </p>
            </>
          )}
        </section>

        <section className="panel">
          <h2>
            <span className="step">2</span> Bucket
            <Info title="What a bucket is" label="about buckets">
              <p>
                A separate vault for a separate purpose — camera roll, documents, one per person —
                each with its own key and its own folder. Nothing in one can be read with another's
                password.
              </p>
              <p>
                Exactly one bucket can claim the camera roll, so two of them cannot quietly back up
                the same photos twice.
              </p>
            </Info>
          </h2>
          <BucketsPanel
            activeId={activeBucket?.id ?? null}
            revision={registryRevision}
            onActivate={(bucket) => void openBucket(bucket)}
            onStatus={setStatus}
          />
        </section>

        <section className={vaultId ? "panel" : "panel accent"}>
          <h2>
            <span className="step">3</span> Vault{activeBucket ? ` — ${activeBucket.name}` : ""}
            <Info title="Two different passwords" label="about the vault password">
              <p>
                The <strong>vault password</strong> derives the key that decrypts your files. It
                never reaches the server, and nobody can reset it.
              </p>
              <p>
                The <strong>account password</strong>, under Account, only guards sync and settings.
                Losing it is an inconvenience; losing the vault password is not.
              </p>
            </Info>
          </h2>

          {vaultId ? (
            <div className="row">
              <span className="badge">
                <span className="dot" />
                Unlocked · {vaultId}
              </span>
              <button className="ghost" onClick={() => void lockVault()} disabled={busy}>
                Lock now
              </button>
            </div>
          ) : (
            <>
              <div className="tabs" style={{ maxWidth: 340 }}>
                <button
                  className={unlockMode === "password" ? "tab active" : "tab"}
                  onClick={() => setUnlockMode("password")}
                >
                  Password
                </button>
                <button
                  className={unlockMode === "phrase" ? "tab active" : "tab"}
                  onClick={() => setUnlockMode("phrase")}
                >
                  Recovery phrase
                </button>
              </div>

              {unlockMode === "password" ? (
                <>
                  <div className="row">
                    <input
                      type="password"
                      placeholder="Vault password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      onKeyDown={(e) => e.key === "Enter" && canSubmit && void unlockVault()}
                    />
                    <button className="ghost" onClick={() => void createVault()} disabled={busy || !canSubmit}>
                      Create new
                    </button>
                    <button onClick={() => void unlockVault()} disabled={busy || !canSubmit}>
                      Unlock
                    </button>
                  </div>
                  {/* Only while creating a vault is a strength reading useful. Showing it during an
                      unlock would rate a password that is already fixed, and rating it *wrong*
                      would read as "this vault is weak" when the meter simply cannot know. */}
                  {reactive && !vaultId && password.length > 0 && <StrengthMeter value={password} />}
                </>
              ) : (
                <>
                  <textarea
                    className="phrase-entry"
                    placeholder="Type or paste your 24 words. Capitals, line breaks and numbering are all fine."
                    value={phrase}
                    spellCheck={false}
                    onChange={(e) => setPhrase(e.target.value)}
                  />
                  <PhraseHint phrase={phrase} />
                  <div className="row">
                    <span style={{ flex: 1 }} />
                    <button onClick={() => void unlockVault()} disabled={busy || !canSubmit}>
                      Unlock with phrase
                    </button>
                  </div>
                </>
              )}
            </>
          )}
        </section>

        {reveal && (
          <RecoveryPhrase
            phrase={reveal.phrase}
            code={reveal.code}
            fingerprint={reveal.fingerprint}
            rotated={reveal.rotated}
            onNotify={(message, tone) => notify(message, tone)}
            onDone={() => setReveal(null)}
          />
        )}

        {vaultId && !reveal && (
          <>
            <nav className="tabs">
              {TABS.map(({ id, label }) => (
                <button
                  key={id}
                  className={tab === id ? "tab active" : "tab"}
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))}
            </nav>

            {/* Keyed so switching tabs re-runs the panel's entrance animation rather than
                swapping content inside a static box. */}
            <div key={tab} className="rise">
              {tab === "files" && <FileBrowser onStatus={setStatus} notify={notify} />}
              {tab === "import" && <ImportPanel onStatus={setStatus} />}
              {tab === "migrate" && <MigratePanel enabled={backend === "drive"} onStatus={setStatus} />}
              {tab === "maintenance" && (
                <MaintenancePanel
                  onStatus={setStatus}
                  onRecoveryPhrase={(next, code, fingerprint) =>
                    setReveal({ phrase: next, code, fingerprint, rotated: true })
                  }
                  notify={notify}
                />
              )}
              {tab === "security" && <SecurityPanel vaultId={vaultId} onStatus={setStatus} />}
            </div>
          </>
        )}
      </div>

      <Toasts toasts={toasts} onDismiss={dismiss} />

      <footer className={busy ? "status busy" : "status"}>
        <span className="beacon dot" data-pulse={busy ? "working" : undefined} />
        <span>
          <Crossfade on={reactive}>{status}</Crossfade>
        </span>
        <span className="trailing">
          <span className="pill">{backend === "drive" ? "Drive" : "In-browser"}</span>
          <span className="pill">{vaultId ? "Unlocked" : "Locked"}</span>
        </span>
      </footer>
    </>
  );
}

/**
 * Live feedback while a phrase is being typed.
 *
 * Word count and the check value, nothing more. Telling someone *which* word is wrong before they
 * have finished typing is noise; telling them the whole thing is invalid at word 3 is worse.
 */
function PhraseHint({ phrase }: { phrase: string }) {
  const client = useMemo(() => vaultClient(), []);
  const [state, setState] = useState<{ tone: string; text: string }>({ tone: "", text: " " });

  useEffect(() => {
    let cancelled = false;
    // Debounced: checking on every keystroke would post 24 messages while someone
    // types a phrase, and the answer is only interesting once they stop.
    const timer = window.setTimeout(async () => {
      if (!phrase.trim()) {
        if (!cancelled) setState({ tone: "", text: " " });
        return;
      }
      const check = await client.phraseCheck(phrase);
      if (cancelled) return;
      if (check.valid) {
        setState({ tone: "ok", text: `Valid phrase · check value ${check.fingerprint}` });
      } else if (check.words < check.expected) {
        // Counting up is not an error — it is someone halfway through typing.
        setState({ tone: "", text: `${check.words} of ${check.expected} words` });
      } else if (check.words > check.expected) {
        setState({ tone: "bad", text: `${check.words} words — a phrase is ${check.expected}` });
      } else {
        setState({ tone: "bad", text: check.error ?? "Not a valid phrase" });
      }
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [phrase, client]);

  return <div className={`phrase-status ${state.tone}`}>{state.text}</div>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function FileBrowser({
  onStatus,
  notify,
}: {
  onStatus: (message: string) => void;
  notify: (message: string, tone?: "info" | "good" | "bad", action?: { label: string; run: () => void }) => void;
}) {
  const client = useMemo(() => vaultClient(), []);
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<DirEntry[]>([]);
  const [filter, setFilter] = useState("");
  const [dragging, setDragging] = useState(false);
  const [loading, setLoading] = useState(true);
  const [progress, setProgress] = useState<{ done: number; total: number; label: string } | null>(null);

  const refresh = useCallback(
    async (next = path) => {
      const { entries } = await client.list(next);
      setEntries(entries);
      setPath(next);
      setLoading(false);
    },
    [client, path],
  );

  useEffect(() => {
    void refresh("");
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const upload = async (files: FileList | File[] | null) => {
    const list = files ? Array.from(files as ArrayLike<File>) : [];
    if (list.length === 0) return;

    setProgress({ done: 0, total: list.length, label: "Encrypting" });
    try {
      for (const [index, file] of list.entries()) {
        onStatus(`Encrypting ${file.name}…`);
        // Encryption happens in the worker before a single byte would go anywhere.
        await client.upload(path ? `${path}/${file.name}` : file.name, await file.arrayBuffer());
        setProgress({ done: index + 1, total: list.length, label: "Encrypting" });
      }
      notify(`Encrypted and stored ${list.length} file${list.length === 1 ? "" : "s"}.`, "good");
      await refresh();
    } catch (error) {
      notify(error instanceof Error ? error.message : "Upload failed.", "bad");
    } finally {
      setProgress(null);
    }
  };

  /**
   * Collect dropped files, including the contents of dropped folders.
   *
   * `DataTransferItem.webkitGetAsEntry` is the only way to see inside a dropped directory; without
   * it, dragging a folder silently uploads nothing, which reads as the app being broken.
   */
  const collectDropped = async (transfer: DataTransfer): Promise<File[]> => {
    const entries = Array.from(transfer.items)
      .map((item) => item.webkitGetAsEntry?.())
      .filter((entry): entry is FileSystemEntry => Boolean(entry));

    if (entries.length === 0) return Array.from(transfer.files);

    const out: File[] = [];
    const walk = async (entry: FileSystemEntry): Promise<void> => {
      if (entry.isFile) {
        const file = await new Promise<File>((resolve, reject) =>
          (entry as FileSystemFileEntry).file(resolve, reject),
        );
        out.push(file);
        return;
      }
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      // readEntries returns at most 100 at a time and must be called until it returns empty.
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
          reader.readEntries(resolve, reject),
        );
        if (batch.length === 0) break;
        for (const child of batch) await walk(child);
      }
    };
    for (const entry of entries) await walk(entry);
    return out;
  };

  const remove = async (name: string) => {
    const full = path ? `${path}/${name}` : name;
    const { entry } = await client.remove(full);
    notify(`Moved ${name} to the trash.`, "info", {
      label: "Undo",
      run: () => {
        void client.trashRestore(entry.id).then(async ({ path: restored }) => {
          notify(`Restored ${restored}.`, "good");
          await refresh();
        });
      },
    });
    await refresh();
  };

  const download = async (name: string) => {
    const full = path ? `${path}/${name}` : name;
    onStatus(`Decrypting ${name}…`);
    const { data } = await client.download(full);
    const url = URL.createObjectURL(new Blob([data]));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    URL.revokeObjectURL(url);
    onStatus(`Decrypted ${name}.`);
  };

  const exportEverything = async () => {
    setProgress({ done: 0, total: 0, label: "Decrypting" });
    client.onExportProgress = (p) =>
      setProgress({ done: p.filesDone, total: 0, label: `Decrypting ${p.path}` });
    try {
      const { summary, data } = await client.exportVault();
      const url = URL.createObjectURL(new Blob([data], { type: "application/zip" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `obscura-export-${new Date().toISOString().slice(0, 10)}.zip`;
      anchor.click();
      URL.revokeObjectURL(url);
      notify(
        `Exported ${summary.files} file${summary.files === 1 ? "" : "s"} (${formatBytes(summary.bytes)})` +
          (summary.failures.length ? ` · ${summary.failures.length} could not be read` : ""),
        summary.failures.length ? "bad" : "good",
      );
    } catch (error) {
      notify(error instanceof Error ? error.message : "Export failed.", "bad");
    } finally {
      client.onExportProgress = null;
      setProgress(null);
    }
  };

  const segments = path ? path.split("/") : [];
  const needle = filter.trim().toLowerCase();
  // `.obscura` holds the trash, the import checkpoint, and the media index. It is the vault's own
  // bookkeeping, not the user's files — showing it invites people to delete it, and deleting it
  // discards every recoverable item in the trash.
  const userVisible = entries.filter((entry) => entry.name !== ".obscura");
  const visible = needle
    ? userVisible.filter((entry) => entry.name.toLowerCase().includes(needle))
    : userVisible;

  return (
    <section
      className={dragging ? "panel dropzone dragging" : "panel dropzone"}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        // Only clear when the pointer actually leaves the panel, not when it crosses a child.
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void collectDropped(event.dataTransfer).then(upload);
      }}
    >
      <div className="row">
        <nav className="crumbs">
          <button onClick={() => void refresh("")}>Vault</button>
          {segments.map((segment, index) => (
            <span key={index} style={{ display: "contents" }}>
              <span className="sep">/</span>
              {index === segments.length - 1 ? (
                <span className="here">{segment}</span>
              ) : (
                <button onClick={() => void refresh(segments.slice(0, index + 1).join("/"))}>
                  {segment}
                </button>
              )}
            </span>
          ))}
        </nav>
        <input
          type="search"
          placeholder="Filter this folder"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          style={{ maxWidth: 220 }}
        />
      </div>

      <div className="row">
        <label className="filebutton">
          ⬆ Upload
          <input type="file" multiple onChange={(e) => void upload(e.target.files)} hidden />
        </label>
        <button
          className="ghost"
          onClick={async () => {
            const name = prompt("New folder name");
            if (!name) return;
            await client.mkdir(path ? `${path}/${name}` : name);
            await refresh();
          }}
        >
          New folder
        </button>
        <span style={{ flex: 1 }} />
        <button className="ghost" onClick={() => void exportEverything()} disabled={Boolean(progress)}>
          Export everything
        </button>
        <Info title="What an export gives you" label="about exporting">
          <p>
            A ZIP of your files, <strong>decrypted</strong>, readable by anything. This is the escape
            hatch: it is what makes the vault a place you keep things rather than a place they get
            stuck.
          </p>
          <p>
            The archive has no protection of its own. Treat the downloaded file the way you would
            treat the originals, and delete it when you are done with it.
          </p>
          <p>Deleted files in the trash are deliberately left out.</p>
        </Info>
      </div>

      {progress && (
        <div className="progress">
          <div className={progress.total ? "bar" : "bar indeterminate"}>
            <span
              style={progress.total ? { width: `${Math.round((progress.done / progress.total) * 100)}%` } : undefined}
            />
          </div>
          <p className="hint">
            {progress.label}
            {progress.total ? ` ${progress.done} / ${progress.total}` : progress.done ? ` · ${progress.done} done` : ""}
          </p>
        </div>
      )}

      {loading ? (
        <ul className="entries">
          {[0, 1, 2].map((i) => (
            <li key={i}>
              <span className="skeleton" style={{ width: `${45 - i * 8}%` }} />
            </li>
          ))}
        </ul>
      ) : userVisible.length === 0 ? (
        <div className="empty">
          <LockMark state="unlocked" size={58} idPrefix="empty" />
          <strong>This folder is empty</strong>
          <p>
            Drop files anywhere on this panel, or use Upload. They are encrypted here, in this tab,
            before anything is sent.
          </p>
        </div>
      ) : visible.length === 0 ? (
        <div className="empty">
          <strong>Nothing matches “{filter}”</strong>
          <p>{userVisible.length} item(s) in this folder.</p>
        </div>
      ) : (
        <ul className="entries stagger">
          {visible.map((entry) => (
            <li key={entry.storedName}>
              <span
                className={entry.kind === "directory" ? "name dir" : "name"}
                onClick={() =>
                  entry.kind === "directory"
                    ? void refresh(path ? `${path}/${entry.name}` : entry.name)
                    : void download(entry.name)
                }
              >
                <span className="glyph">{entry.kind === "directory" ? "▸" : "◆"}</span>
                {entry.name}
              </span>
              <span className="row" style={{ margin: 0, gap: 6 }}>
                <span className="meta">{entry.kind === "directory" ? "folder" : "encrypted"}</span>
                {entry.kind === "file" && (
                  <button className="quiet" onClick={() => void remove(entry.name)}>
                    delete
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function MigratePanel({ enabled, onStatus }: { enabled: boolean; onStatus: (m: string) => void }) {
  const client = useMemo(() => vaultClient(), []);
  const [fileIds, setFileIds] = useState("");
  const [purge, setPurge] = useState(false);
  const [records, setRecords] = useState<MigrateRecord[]>([]);

  useEffect(() => {
    client.onMigrateProgress = (record) =>
      setRecords((current) => [...current.filter((r) => r.fileId !== record.fileId), record]);
    return () => {
      client.onMigrateProgress = null;
    };
  }, [client]);

  const migrate = async () => {
    const ids = fileIds.split(/[\s,]+/).filter(Boolean);
    if (!ids.length) return;
    setRecords([]);
    onStatus(`Encrypting ${ids.length} existing Drive file(s) in place…`);
    const summary = await client.migrate(ids, purge);
    onStatus(
      `Done — ${summary.encrypted} encrypted, ${summary.skipped} already encrypted, ${summary.failed} failed.`,
    );
  };

  return (
    <section className="panel">
      <h2>
        Encrypt files already in your Drive
        <Info title="How in-place encryption works" label="about in-place encryption">
          <p>
            Each file's <em>contents</em> are replaced with ciphertext while the Drive file itself
            stays the same one — so links, permissions, and comments all survive.
          </p>
          <p>
            It works on binary files: photos, video, PDFs. It cannot touch Google Docs, Sheets, or
            Slides, which have no downloadable original to replace.
          </p>
        </Info>
      </h2>

      {!enabled && (
        <div className="notice warn">
          <span className="mark">!</span>
          <div>Switch storage to Google Drive to use this.</div>
        </div>
      )}

      <textarea
        placeholder="Drive file IDs, one per line (from the Google Picker)"
        value={fileIds}
        onChange={(e) => setFileIds(e.target.value)}
        rows={4}
      />

      <label className="check">
        <input type="checkbox" checked={purge} onChange={(e) => setPurge(e.target.checked)} />
        <span>
          Also delete the old versions from Drive's version history
          <Info title="What purging does, and does not do" label="about purging revisions">
            <p>
              <strong>Without it</strong> the current version is encrypted, but the original
              plaintext stays in Drive's version history — one click away, and still readable by
              Google.
            </p>
            <p>
              <strong>With it</strong> those revisions are deleted. But Drive keeps deleted data for
              around 30 days, and Google's backups can hold copies for up to six months. So this
              means <em>removed from your Drive</em>, never <em>erased from Google's servers</em>.
            </p>
            <p>
              Nothing is purged until the encrypted copy has been downloaded back from Drive and
              proven to decrypt to the original, byte for byte.
            </p>
          </Info>
        </span>
      </label>

      <div className="row">
        <button onClick={() => void migrate()} disabled={!enabled || !fileIds.trim()}>
          {purge ? "Encrypt and purge old versions" : "Encrypt in place"}
        </button>
      </div>

      {records.length > 0 && (
        <ul className="entries stagger">
          {records.map((record) => (
            <li key={record.fileId}>
              <span className="name">
                <span className="glyph">◆</span>
                {record.fileId}
              </span>
              <span className={record.stage === "failed" ? "meta" : "meta"}>
                {record.stage}
                {record.error ? ` — ${record.error}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SecurityPanel({ vaultId, onStatus }: { vaultId: string; onStatus: (m: string) => void }) {
  const client = useMemo(() => vaultClient(), []);
  const [email, setEmail] = useState("");
  const [accountPassword, setAccountPassword] = useState("");
  const [totp, setTotp] = useState<{ challengeId: string; secretBase32: string } | null>(null);
  const [code, setCode] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);

  const registerAndLogin = async () => {
    try {
      // Signing in comes first: the server has rules for new passwords that an existing one need not meet.
      try {
        await api.login(email, accountPassword);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 401)) throw error;
        await api.register(email, accountPassword);
        await api.login(email, accountPassword);
      }
      onStatus("Signed in. Your account password is separate from your vault password.");
    } catch (error) {
      onStatus(error instanceof Error ? error.message : "Sign-in failed.");
    }
  };

  const enrollPasskey = async () => {
    try {
      const prf = await passkeyPrf(vaultId);
      if (!prf) {
        onStatus(
          "This authenticator does not support the PRF extension, so it cannot unlock the vault. " +
            "You can still use it to sign in to your account.",
        );
        return;
      }
      const { wrap } = await client.enrollPasskey(prf.prfOutput, prf.credentialId);
      await api.putKeyWrap(vaultId, (wrap as { id: string }).id, wrap);
      onStatus("Passkey unlock enrolled. Your password still works and was not replaced.");
    } catch (error) {
      onStatus(error instanceof Error ? error.message : "Passkey enrolment failed.");
    }
  };

  return (
    <section className="panel">
      <h2>Account</h2>

      <h3>Sign in (protects sync and settings)</h3>
      <div className="row">
        <input placeholder="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        <input
          type="password"
          placeholder="account password"
          value={accountPassword}
          onChange={(e) => setAccountPassword(e.target.value)}
        />
        <button onClick={() => void registerAndLogin()} disabled={!email || !accountPassword}>
          Sign in
        </button>
      </div>
      <div className="row">
        <button className="ghost" onClick={() => void api.logout().then(() => onStatus("Signed out."))}>
          Sign out
        </button>
      </div>

      <h3>
        Two-factor
        <Info title="Why 2FA cannot protect your files" label="about two-factor authentication">
          <p>
            A six-digit code is derived from the clock, not from a secret only you hold — so there
            is nothing in it for a key to be built from. Any design claiming otherwise is either
            handing the server part of your key or storing a second file next to the vault.
          </p>
          <p>
            It genuinely protects <strong>your account</strong>: signing in, enrolling devices,
            downloading your wrapped keys. That is worth having. It is just not the same thing.
          </p>
        </Info>
      </h3>
      {!totp ? (
        <div className="row">
          <button
            className="ghost"
            onClick={async () => {
              const enroll = await api.totpEnroll();
              setTotp(enroll);
            }}
          >
            Set up authenticator app
          </button>
        </div>
      ) : (
        <>
          <p className="code">{totp.secretBase32}</p>
          <div className="row">
            <input placeholder="6-digit code" value={code} onChange={(e) => setCode(e.target.value)} />
            <button
              onClick={async () => {
                const result = await api.totpConfirm(totp.challengeId, code);
                setBackupCodes(result.backupCodes);
                setTotp(null);
                onStatus("Two-factor enabled.");
              }}
            >
              Confirm
            </button>
          </div>
        </>
      )}
      {backupCodes && (
        <div className="notice">
          <span className="mark">✦</span>
          <div>
            <strong>Backup codes — shown once.</strong>
            <p className="code" style={{ marginTop: 8 }}>
              {backupCodes.join("  ")}
            </p>
          </div>
        </div>
      )}

      <h3>Passkey unlock (this one does protect your files)</h3>
      <p className="hint" style={{ marginTop: 0 }}>
        Derives a key from your authenticator using the WebAuthn PRF extension. Added alongside your
        password — it never replaces it.
      </p>
      <div className="row">
        <button className="ghost" onClick={() => void enrollPasskey()}>
          Enrol this passkey for vault unlock
        </button>
      </div>
    </section>
  );
}

export { setSession };
