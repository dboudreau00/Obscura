/**
 * Bucket management.
 *
 * A bucket is a vault plus a storage target plus a policy. Separate buckets have unrelated master
 * keys, which is the whole point: the password on a bucket shared with family must not open the
 * private one. The UI's job is to make that boundary visible, because it is invisible in the
 * storage provider — to Google, every bucket looks like the same kind of opaque folder.
 *
 * Renders without its own panel: the console owns the numbered step it sits in, and a panel inside a
 * panel gives the eye a border it has to work out the meaning of.
 */

import { useEffect, useMemo, useState } from "react";

import { createBucket, type BucketDefinition, type BucketPurpose } from "@obscura/crypto-core";
import { Info } from "./Info.tsx";
import { loadRegistry, saveRegistry } from "./bucketStore.ts";

const PURPOSES: { value: BucketPurpose; label: string; hint: string; glyph: string }[] = [
  { value: "photos", label: "Photos", hint: "Camera roll and imports from Google Photos.", glyph: "◈" },
  { value: "drive", label: "Drive documents", hint: "Files that already live in your Drive.", glyph: "▸" },
  { value: "files", label: "Other files", hint: "Anything else you want encrypted.", glyph: "◆" },
];

export function BucketsPanel({
  activeId,
  revision,
  onActivate,
  onStatus,
}: {
  activeId: string | null;
  /**
   * Bumped by the parent whenever it writes to the registry — creating a vault, for instance.
   *
   * Without it this panel keeps the copy it loaded on mount, so a bucket that just had a vault
   * created still reads "no vault yet". The list is the user's map of where their data is; showing
   * a stale one is worse than showing nothing.
   */
  revision: number;
  onActivate: (bucket: BucketDefinition) => void;
  onStatus: (message: string) => void;
}) {
  const [registry, setRegistry] = useState(() => loadRegistry());

  useEffect(() => {
    setRegistry(loadRegistry());
  }, [revision]);
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState<BucketPurpose>("photos");
  const [folder, setFolder] = useState("");
  const buckets = useMemo(() => [...registry.list()], [registry]);

  const commit = (mutate: () => void) => {
    try {
      mutate();
      saveRegistry(registry);
      // BucketRegistry mutates in place, so a new object is needed to re-render.
      setRegistry(loadRegistry());
    } catch (error) {
      onStatus(error instanceof Error ? error.message : "Could not update buckets.");
    }
  };

  const add = () =>
    commit(() => {
      registry.add(
        createBucket(
          name.trim(),
          purpose,
          folder.trim() ? { kind: "drive", rootFolderName: folder.trim() } : { kind: "memory" },
        ),
      );
      setName("");
      setFolder("");
      onStatus(`Bucket “${name.trim()}” added. Open it, then create or unlock its vault.`);
    });

  return (
    <>
      {buckets.length === 0 ? (
        <p className="hint" style={{ marginTop: 0 }}>
          No buckets yet. Add one below — most people start with a single “Camera roll”.
        </p>
      ) : (
        <ul className="entries stagger" style={{ marginTop: 0 }}>
          {buckets.map((bucket) => (
            <li key={bucket.id}>
              <span
                className={bucket.id === activeId ? "name dir" : "name"}
                onClick={() => onActivate(bucket)}
              >
                <span className="glyph">
                  {PURPOSES.find((option) => option.value === bucket.purpose)?.glyph ?? "◆"}
                </span>
                {bucket.name}
                {bucket.policy.cameraRoll && <span className="pill">camera roll</span>}
                {!bucket.vaultId && <span className="pill">no vault yet</span>}
              </span>
              <span className="row" style={{ margin: 0, gap: 6 }}>
                <span className="meta">
                  {bucket.backend.kind === "drive"
                    ? `Drive / ${bucket.backend.rootFolderName}`
                    : "in-browser"}
                </span>
                <button
                  className="quiet"
                  onClick={() =>
                    commit(() =>
                      registry.setCameraRollBucket(bucket.policy.cameraRoll ? null : bucket.id),
                    )
                  }
                >
                  {bucket.policy.cameraRoll ? "unset camera roll" : "set camera roll"}
                </button>
                <button className="quiet" onClick={() => commit(() => registry.remove(bucket.id))}>
                  forget
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <h3>Add a bucket</h3>
      <div className="row">
        <input
          placeholder="Name, e.g. Camera roll"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <select value={purpose} onChange={(e) => setPurpose(e.target.value as BucketPurpose)}>
          {PURPOSES.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <input
          placeholder="Drive folder name (blank = in-browser)"
          value={folder}
          onChange={(e) => setFolder(e.target.value)}
        />
        <button onClick={add} disabled={!name.trim()}>
          Add
        </button>
      </div>
      <p className="hint">{PURPOSES.find((option) => option.value === purpose)?.hint}</p>

      <div className="notice">
        <span className="mark">✦</span>
        <div>
          <strong>“Forget” never deletes anything</strong> — it removes the bucket from this
          device's list only.
          <Info title="Where this list lives" label="about the bucket list">
            <p>
              The vault and its contents stay exactly where they are. Adding a bucket back with the
              same folder name reconnects to it.
            </p>
            <p>
              This list is stored in this browser and is <strong>never sent to the server</strong>.
              Bucket names say a lot about what you are storing, and that is precisely the sort of
              thing the server is designed not to learn.
            </p>
            <p>The cost is real, and it is deliberate: a new device starts with an empty list.</p>
          </Info>
        </div>
      </div>
    </>
  );
}
