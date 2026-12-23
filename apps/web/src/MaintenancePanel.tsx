/**
 * Trash, keys, and integrity — the three things a vault needs that a file browser does not show.
 *
 * Grouped together because they share an audience: someone who has already trusted this with real
 * data and now needs to recover a mistake, rotate a credential, or check nothing rotted. That is a
 * different mode from browsing, and mixing the two puts "empty trash" next to "download".
 */

import { useCallback, useEffect, useMemo, useState } from "react";

import { Info } from "./Info.tsx";
import { LockMark } from "./LockMark.tsx";
import {
  vaultClient,
  type FsckReport,
  type KeyWrapSummary,
  type TrashEntry,
} from "./vaultClient.ts";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

const WRAP_GLYPH: Record<string, string> = {
  password: "✦",
  passkey: "⬡",
  recovery: "❖",
  device: "▣",
};

export interface MaintenancePanelProps {
  onStatus: (message: string) => void;
  /** Hands a freshly rotated phrase up to the app, which shows it in the reveal flow. */
  onRecoveryPhrase: (phrase: string, code: string, fingerprint: string) => void;
  notify: (message: string, tone?: "info" | "good" | "bad") => void;
}

export function MaintenancePanel({ onStatus, onRecoveryPhrase, notify }: MaintenancePanelProps) {
  const client = useMemo(() => vaultClient(), []);
  const [trash, setTrash] = useState<TrashEntry[]>([]);
  const [wraps, setWraps] = useState<KeyWrapSummary[]>([]);
  const [report, setReport] = useState<FsckReport | null>(null);
  const [busy, setBusy] = useState(false);

  const [currentPassword, setCurrentPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const refresh = useCallback(async () => {
    const [trashResult, wrapResult] = await Promise.all([client.trashList(), client.listWraps()]);
    setTrash(trashResult.entries);
    setWraps(wrapResult.wraps);
  }, [client]);

  useEffect(() => {
    void refresh().catch(() => {
      /* The panel is read-only until the vault is open; nothing to report. */
    });
  }, [refresh]);

  const run = async (label: string, task: () => Promise<string>) => {
    setBusy(true);
    onStatus(`${label}…`);
    try {
      const message = await task();
      onStatus(message);
      notify(message, "good");
      await refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : `${label} failed.`;
      onStatus(message);
      notify(message, "bad");
    } finally {
      setBusy(false);
    }
  };

  const downloadKeyBackup = async (
    options: { protection?: "none" | "password" | "phrase"; passphrase?: string; phrase?: string } = {},
  ) => {
    const { text } = await client.keyBackup(options);
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `obscura-key-backup-${new Date().toISOString().slice(0, 10)}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    notify(
      options.protection && options.protection !== "none"
        ? "Sealed key backup saved."
        : "Unsealed key backup saved. Keep it where you would keep the vault itself.",
      options.protection && options.protection !== "none" ? "good" : "bad",
    );
  };

  const trashBytes = trash.reduce((sum, entry) => sum + entry.size, 0);

  return (
    <>
      <section className="panel">
        <h2>
          Trash
          <Info title="Why nothing expires here" label="about the trash">
            <p>
              Deleted files move here instead of being destroyed. Nothing expires on a timer.
            </p>
            <p>
              In a vault only you can read, an item that vanished while you were away is not
              recoverable by anyone — so emptying is always something you do deliberately. Drive
              gives you 30 days to change your mind and Google Photos 60; offering zero would be
              worse than the thing this replaces.
            </p>
          </Info>
        </h2>

        {trash.length === 0 ? (
          <div className="empty">
            <LockMark state="locked" size={44} idPrefix="mt" />
            <strong>Trash is empty</strong>
            <p>Deleted files land here first, and stay until you say otherwise.</p>
          </div>
        ) : (
          <>
            <ul className="entries stagger">
              {trash.map((entry) => (
                <li key={entry.id}>
                  <span className="name">
                    <span className="glyph">◆</span>
                    {entry.originalPath ?? "Name lost"}
                  </span>
                  <span className="row" style={{ margin: 0, gap: 6 }}>
                    <span className="meta">
                      {formatBytes(entry.size)}
                      {entry.deletedAt && ` · ${new Date(entry.deletedAt).toLocaleDateString()}`}
                    </span>
                    <button
                      className="ghost"
                      disabled={busy}
                      onClick={() =>
                        void run("Restoring", async () => {
                          const { path } = await client.trashRestore(entry.id);
                          return `Restored to ${path}.`;
                        })
                      }
                    >
                      Restore
                    </button>
                    <button
                      className="quiet"
                      disabled={busy}
                      onClick={() =>
                        void run("Deleting permanently", async () => {
                          await client.trashPurge(entry.id);
                          return "Permanently deleted.";
                        })
                      }
                    >
                      delete forever
                    </button>
                  </span>
                </li>
              ))}
            </ul>
            <div className="row" style={{ marginTop: 16 }}>
              <button
                className="ghost"
                disabled={busy}
                onClick={() =>
                  void run("Emptying trash", async () => {
                    const result = await client.trashEmpty();
                    return `Emptied — ${result.purged} item(s), ${formatBytes(result.reclaimedBytes)} reclaimed.`;
                  })
                }
              >
                Empty trash ({formatBytes(trashBytes)})
              </button>
            </div>
          </>
        )}
      </section>

      <section className="panel">
        <h2>Vault password and keys</h2>

        <h3>Change vault password</h3>
        <div className="row">
          <input
            type="password"
            placeholder="Current password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
          />
          <input
            type="password"
            placeholder="New password"
            value={nextPassword}
            onChange={(e) => setNextPassword(e.target.value)}
          />
          <input
            type="password"
            placeholder="Repeat new password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
          />
          <button
            disabled={busy || !currentPassword || nextPassword.length < 8 || nextPassword !== confirmPassword}
            onClick={() =>
              void run("Changing password", async () => {
                await client.changePassword(currentPassword, nextPassword);
                setCurrentPassword("");
                setNextPassword("");
                setConfirmPassword("");
                return "Password changed. Your files were not re-encrypted.";
              })
            }
          >
            Change
          </button>
        </div>
        {nextPassword && nextPassword.length < 8 && (
          <p className="hint" style={{ color: "var(--warn)" }}>
            Use at least 8 characters.
          </p>
        )}
        {confirmPassword && nextPassword !== confirmPassword && (
          <p className="hint" style={{ color: "var(--warn)" }}>
            The two new passwords do not match.
          </p>
        )}

        <div className="notice warn">
          <span className="mark">!</span>
          <div>
            Changing your password does <strong>not</strong> re-encrypt your files.
            <Info title="What a password change actually changes" label="about changing your password">
              <p>
                It re-wraps the key that opens your vault, so the old password stops working{" "}
                <em>here</em>. It does not touch the files, because the key they were encrypted with
                has not changed — every filename and every chunk is derived from it, so changing it
                would mean rewriting the entire vault.
              </p>
              <p>
                The consequence: <strong>if someone already copied your vault folder, your old
                password still opens their copy.</strong> Cryptomator and Proton Drive behave the
                same way.
              </p>
              <p>
                If you believe the password was genuinely exposed, the only complete fix is a new
                vault and a fresh upload.
              </p>
            </Info>
          </div>
        </div>

        <h3>Unlock methods</h3>
        <ul className="entries stagger">
          {wraps.map((wrap) => (
            <li key={wrap.id}>
              <span className="name">
                <span className="glyph">{WRAP_GLYPH[wrap.type] ?? "◆"}</span>
                {wrap.label}
              </span>
              <span className="row" style={{ margin: 0, gap: 6 }}>
                <span className="meta">
                  {wrap.type} · {new Date(wrap.createdAt).toLocaleDateString()}
                </span>
                {wraps.length > 1 && wrap.type !== "password" && (
                  <button
                    className="quiet"
                    disabled={busy}
                    onClick={() =>
                      void run("Revoking", async () => {
                        await client.revokeWrap(wrap.id);
                        return `${wrap.label} revoked.`;
                      })
                    }
                  >
                    revoke
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>

        <div className="row" style={{ marginTop: 16 }}>
          <button
            className="ghost"
            disabled={busy}
            onClick={() =>
              void run("Issuing a new recovery phrase", async () => {
                const { recoveryPhrase, recoveryCode, fingerprint } = await client.rotateRecovery();
                onRecoveryPhrase(recoveryPhrase, recoveryCode, fingerprint);
                return "New recovery phrase issued. The old one no longer works.";
              })
            }
          >
            Issue a new recovery phrase
          </button>
          <button
            disabled={busy}
            onClick={() =>
              void run("Sealing key backup", async () => {
                const passphrase = prompt(
                  "Passphrase to seal the backup with.\n\n" +
                    "Use something different from your vault password — this file may end up " +
                    "somewhere the vault never goes.",
                );
                if (!passphrase) return "Cancelled.";
                await downloadKeyBackup({ protection: "password", passphrase });
                return "Sealed key backup saved.";
              })
            }
          >
            Key backup, sealed
          </button>
          <button className="ghost" disabled={busy} onClick={() => void downloadKeyBackup()}>
            Unsealed
          </button>
          <Info title="What a key backup is for, and why sealing matters" label="about the key backup">
            <p>
              One small JSON file holding your <strong>wrapped</strong> keys and the vault id — no
              plaintext, no readable key.
            </p>
            <p>
              It covers the one failure that otherwise destroys a vault whose data is completely
              intact: the manifest object gets deleted from your storage, and there is then no way
              to unwrap the key even though every encrypted byte is still sitting there.
            </p>
            <p>
              <strong>Unsealed, this file cannot be rate-limited.</strong> Anyone holding it guesses
              passwords against it offline, at their hardware's speed, and no counter anywhere is in
              their way. That is a property of files, not a gap in this app.
            </p>
            <p>
              <strong>Sealed</strong> encrypts the whole thing under a passphrase at roughly{" "}
              <strong>512 MiB and several seconds per guess</strong> — about eight times the cost of
              guessing against your vault itself, on hardware that cannot parallelise its way out.
              You open it approximately never, so that cost is free to you and expensive to everyone
              else.
            </p>
          </Info>
        </div>
      </section>

      <section className="panel">
        <h2>
          Check vault integrity
          <Info title="What the check looks at" label="about the integrity check">
            <p>
              It compares the encrypted folder tree against the objects actually stored, looking for
              half-finished uploads, truncated files, and folders whose contents have become
              unreachable.
            </p>
            <p>
              <strong>Quick</strong> reads sizes and headers. <strong>Deep</strong> downloads and
              authenticates every chunk, which is thorough and expensive. Neither changes anything
              on its own.
            </p>
          </Info>
        </h2>

        <div className="row">
          <button
            className="ghost"
            disabled={busy}
            onClick={() =>
              void run("Checking", async () => {
                const result = await client.fsck(false);
                setReport(result.report);
                return result.summary;
              })
            }
          >
            Quick check
          </button>
          <button
            className="ghost"
            disabled={busy}
            onClick={() =>
              void run("Checking every file", async () => {
                const result = await client.fsck(true);
                setReport(result.report);
                return result.summary;
              })
            }
          >
            Deep check (downloads everything)
          </button>
        </div>

        {report && (
          <>
            <p className="hint">
              {report.checkedFiles} file(s), {report.directories} folder(s),{" "}
              {formatBytes(report.totalCiphertextBytes)} stored.
            </p>
            {report.healthy ? (
              <div className="notice">
                <span className="mark">✓</span>
                <div>No problems found.</div>
              </div>
            ) : (
              <>
                <ul className="entries">
                  {report.findings.slice(0, 50).map((finding) => (
                    <li key={`${finding.kind}:${finding.objectPath}`}>
                      <span className="name">
                        <span className="glyph">!</span>
                        {finding.vaultPath ?? finding.objectPath}
                      </span>
                      <span className="meta">
                        {finding.kind} — {finding.detail}
                      </span>
                    </li>
                  ))}
                </ul>
                {report.findings.some((finding) => finding.repairable) && (
                  <div className="row" style={{ marginTop: 14 }}>
                    <button
                      disabled={busy}
                      onClick={() =>
                        void run("Repairing", async () => {
                          const result = await client.fsckRepair();
                          setReport(null);
                          return `Repaired ${result.repaired}; left ${result.skipped} for you to decide.`;
                        })
                      }
                    >
                      Repair what is safe to repair
                    </button>
                    <Info title="Why so little is repaired automatically" label="about repairs">
                      <p>
                        Only missing folder markers are rebuilt without asking. Everything else needs
                        a decision, because a wrong guess on an encrypted vault destroys the only
                        copy of something — there is no second copy to fall back on.
                      </p>
                    </Info>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </section>
    </>
  );
}
