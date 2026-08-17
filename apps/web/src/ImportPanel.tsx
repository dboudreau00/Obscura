/**
 * Import from Google Photos.
 *
 * Two paths, and the UI's main job is to be honest about why they are not interchangeable:
 *
 *  - **Takeout** keeps capture dates, GPS, faces, and albums, because those live in the sidecar JSON
 *    files inside the archive. It is the only path that works for a whole library.
 *  - **The picker** is quick and needs no download, but Google withholds location data from the API
 *    entirely. Importing 20 years of photos this way discards every coordinate, silently.
 *
 * Neither path deletes anything from Google. That is stated on the surface rather than tucked into a
 * bubble — a user who assumes "imported" means "removed" has made a privacy decision on false
 * information, and that one is too expensive to make them ask for.
 */

import { useCallback, useEffect, useMemo, useState } from "react";

import { Info } from "./Info.tsx";
import { LockMark } from "./LockMark.tsx";
import { vaultClient, type ImportProgress, type ImportSummary } from "./vaultClient.ts";

type Mode = "takeout" | "picker";

export function ImportPanel({ onStatus }: { onStatus: (message: string) => void }) {
  const client = useMemo(() => vaultClient(), []);
  const [mode, setMode] = useState<Mode>("takeout");
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [summaries, setSummaries] = useState<{ label: string; summary: ImportSummary }[]>([]);
  const [running, setRunning] = useState(false);
  const [photosToken, setPhotosToken] = useState("");

  useEffect(() => {
    client.onImportProgress = setProgress;
    return () => {
      client.onImportProgress = null;
    };
  }, [client]);

  const importArchives = useCallback(
    async (files: FileList | null) => {
      if (!files?.length) return;
      setRunning(true);
      setSummaries([]);
      try {
        // Sequential on purpose. Parallel archives would multiply peak memory and interleave
        // checkpoint writes, and the bottleneck is the upload anyway.
        for (const file of Array.from(files)) {
          onStatus(`Importing ${file.name}…`);
          const summary = await client.importTakeout(file);
          setSummaries((current) => [...current, { label: file.name, summary }]);
        }
        onStatus("Import finished. Your originals are still in Google Photos.");
      } catch (error) {
        onStatus(error instanceof Error ? error.message : "Import failed.");
      } finally {
        setRunning(false);
        setProgress(null);
      }
    },
    [client, onStatus],
  );

  const importFromPicker = useCallback(async () => {
    setRunning(true);
    setSummaries([]);
    try {
      onStatus("Opening the Google Photos picker…");
      const { PhotosPickerClient } = await import("@obscura/crypto-core");
      const picker = new PhotosPickerClient({ getAccessToken: async () => photosToken });

      const session = await picker.createSession();
      // Opened before the poll loop starts, so the popup is a direct result of the click and not
      // blocked. Google's picker runs on their origin; this app never sees the user's library.
      window.open(session.pickerUri, "_blank", "noopener,noreferrer");

      onStatus("Waiting for you to finish picking in Google Photos…");
      await picker.waitForSelection(session.id);
      const items = await picker.listMediaItems(session.id);

      onStatus(`Downloading and encrypting ${items.length} item(s)…`);
      const summary = await client.importPicked(items, photosToken);
      setSummaries([{ label: `${items.length} picked item(s)`, summary }]);

      await picker.deleteSession(session.id);
      onStatus("Import finished. Your originals are still in Google Photos.");
    } catch (error) {
      onStatus(error instanceof Error ? error.message : "Picker import failed.");
    } finally {
      setRunning(false);
      setProgress(null);
    }
  }, [client, onStatus, photosToken]);

  return (
    <section className="panel">
      <h2>
        Import from Google Photos
        <Info title="Why Photos can only be a source" label="about importing from Photos">
          <p>
            Google Photos accepts real images and video only, so encrypted files cannot be stored
            there at all — and there is no API to overwrite or delete a media item, so an app cannot
            even clean up its own uploads.
          </p>
          <p>
            Photos comes <strong>in</strong>; Drive holds the encrypted copies. That split is a
            property of Google's APIs, not a decision that can be revisited.
          </p>
        </Info>
      </h2>

      <nav className="tabs">
        <button className={mode === "takeout" ? "tab active" : "tab"} onClick={() => setMode("takeout")}>
          Takeout archive
        </button>
        <button className={mode === "picker" ? "tab active" : "tab"} onClick={() => setMode("picker")}>
          Pick photos
        </button>
      </nav>

      {mode === "takeout" ? (
        <>
          <p style={{ marginTop: 0 }}>
            Request an archive at <code>takeout.google.com</code> — choose Google Photos, and{" "}
            <em>.zip</em> rather than .tgz — then drop the parts here.
            <Info title="How a 50 GB archive fits in a browser tab" label="about Takeout archives">
              <p>
                The file is read a slice at a time and each photo is encrypted as it comes out, so
                the archive never loads into memory. You can hand this a multi-part 50 GB export on
                a laptop.
              </p>
              <p>
                Progress is checkpointed <em>inside the vault</em> every few items, so closing the
                tab and starting again picks up where it left off — even on a different machine.
              </p>
            </Info>
          </p>

          <div className="notice">
            <span className="mark">✦</span>
            <div>
              <strong>This is the path that keeps your metadata.</strong> Capture dates, GPS, faces,
              descriptions, and albums live in the sidecar files inside the archive.
              <Info title="Why the photos alone are not enough" label="about metadata in Takeout">
                <p>
                  Google rewrites the EXIF on export, so the metadata does not travel in the image
                  file — it travels in a JSON sidecar next to it. Reading those is the only way to
                  preserve any of it.
                </p>
                <p>
                  Photos that appear in several albums are stored once and their album membership
                  recorded, so a library with a lot of albums does not import at three times its
                  real size.
                </p>
              </Info>
            </div>
          </div>

          <div className="row">
            <label className="filebutton">
              {running ? "Importing…" : "⬆ Choose Takeout .zip files"}
              <input
                type="file"
                accept=".zip,application/zip"
                multiple
                disabled={running}
                onChange={(e) => void importArchives(e.target.files)}
                hidden
              />
            </label>
            <span className="meta">Safe to interrupt.</span>
          </div>
        </>
      ) : (
        <>
          <p style={{ marginTop: 0 }}>
            Opens Google's own picker. You choose the photos; this app only ever receives what you
            selected and never gains the ability to browse your library.
          </p>

          <div className="notice warn">
            <span className="mark">!</span>
            <div>
              <strong>Location data is lost on this path.</strong> Photos arrive with their EXIF
              intact <em>except</em> the coordinates.
              <Info title="Why the GPS cannot be recovered" label="about lost location data">
                <p>
                  Google's picker download returns everything except location metadata, and offers
                  no parameter to ask for it. It is not a setting — the data is simply not in the
                  response.
                </p>
                <p>
                  If where your photos were taken matters, use a Takeout archive: its sidecar files
                  still carry the coordinates.
                </p>
              </Info>
            </div>
          </div>

          <input
            type="password"
            placeholder="Google OAuth access token (scope: photospicker.mediaitems.readonly)"
            value={photosToken}
            onChange={(e) => setPhotosToken(e.target.value)}
          />
          <div className="row" style={{ marginTop: 12 }}>
            <button onClick={() => void importFromPicker()} disabled={running || !photosToken}>
              {running ? "Importing…" : "Open Google Photos picker"}
            </button>
          </div>
        </>
      )}

      {progress && (
        <div className="progress">
          <div className="bar">
            <span style={{ width: `${Math.round((progress.processed / Math.max(1, progress.total)) * 100)}%` }} />
          </div>
          <p className="hint">
            {progress.processed} / {progress.total} — {progress.entry}
          </p>
        </div>
      )}

      {summaries.length === 0 && !running && !progress && (
        <div className="empty">
          <LockMark state="working" size={44} idPrefix="imp" />
          <strong>Nothing imported yet</strong>
          <p>Whichever path you choose, your originals stay exactly where they are.</p>
        </div>
      )}

      {summaries.map(({ label, summary }) => (
        <div className="notice" key={label}>
          <span className="mark">✓</span>
          <div>
            <strong>{label}</strong>
            <p style={{ margin: "4px 0 0" }}>
              {summary.imported} encrypted and stored
              {summary.duplicates ? `, ${summary.duplicates} already present in another album` : ""}
              {summary.skipped ? `, ${summary.skipped} skipped (already imported)` : ""}
              {summary.failed ? `, ${summary.failed} failed` : ""}.
            </p>
            {summary.withoutMetadata ? (
              <p className="hint">
                {summary.withoutMetadata} item(s) arrived with no sidecar file, so they were stored
                with only the timestamp from the archive itself.
              </p>
            ) : null}
            {summary.failures.length > 0 && (
              <ul className="entries">
                {summary.failures.slice(0, 20).map((failure) => (
                  <li key={failure.entry}>
                    <span className="name">
                      <span className="glyph">!</span>
                      {failure.entry}
                    </span>
                    <span className="meta">{failure.reason}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ))}

      <div className="notice">
        <span className="mark">✦</span>
        <div>
          <strong>Nothing is deleted from Google.</strong> Importing copies your photos into the
          vault; the originals stay in Google Photos until you delete them yourself.
          <Info title="How long a deleted photo really lasts" label="about deletion at Google">
            <p>
              Deleting it yourself puts it in the Photos trash for <strong>60 days</strong> (30 if it
              was never backed up). After that Google's own pipeline takes around two months for
              active systems and <strong>up to six months in backups</strong>.
            </p>
            <p>
              So there is roughly an eight-month tail during which the plaintext is still readable to
              Google, and no part of it can be shortened by anyone — including Google's own support.
            </p>
            <p>
              The corollary is why the phone app exists: a photo encrypted <em>before</em> it is ever
              uploaded has no tail at all.
            </p>
          </Info>
        </div>
      </div>
    </section>
  );
}
