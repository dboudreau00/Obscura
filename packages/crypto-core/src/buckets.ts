/**
 * Buckets — named vaults with a storage target and a policy.
 *
 * The apps used to assume a single implicit vault, which fails the actual requirement: keep the
 * camera roll separate from Drive documents separate from everything else, each with its own key.
 * Separate *vaults* rather than separate folders is the point — compromising the password on a
 * shared-with-family bucket must not expose the private one, and that only holds if the master keys
 * are unrelated.
 *
 * **This registry holds no secrets and is deliberately never synced to the server.** It contains
 * bucket names, purposes, and folder names — which is exactly the metadata the zero-knowledge
 * design promises not to hand over. "Divorce papers" as a bucket name is not something the server
 * should learn. It lives in browser storage and Android preferences, and moving between devices
 * means re-adding the bucket, which is a deliberate trade.
 */

import { toB64u } from "./encoding.ts";
import { ObscuraError } from "./errors.ts";
import { randomBytes } from "./kdf.ts";
import { ARGON2_DEFAULT, DEFAULT_CHUNK_SIZE, type Argon2Params } from "./types.ts";

export const BUCKET_REGISTRY_VERSION = 1;

export type BucketBackendConfig =
  | { kind: "drive"; rootFolderName: string; rootFolderId?: string }
  | { kind: "local"; root: string }
  /** A folder that was picked in a browser. `key` finds the handle, which cannot be written down itself. */
  | { kind: "folder"; name: string; key: string }
  /** The browser's own storage, in a folder of this name. */
  | { kind: "browser"; directory: string }
  | { kind: "memory" };

/**
 * What a bucket is for. Purely advisory — it drives defaults and UI grouping, and never grants or
 * restricts access, so a mislabelled bucket is untidy rather than unsafe.
 */
export type BucketPurpose = "photos" | "drive" | "files";

export interface BucketPolicy {
  /** Receives new camera-roll media automatically. At most one bucket may claim this. */
  cameraRoll: boolean;
  /** Upload only on unmetered networks. Default on: silently burning a data plan is a real harm. */
  wifiOnly: boolean;
  /** Minutes of inactivity before the key is wiped. 0 disables auto-lock. */
  autoLockMinutes: number;
  chunkSize: number;
  argon2: Argon2Params;
}

export interface BucketDefinition {
  id: string;
  name: string;
  purpose: BucketPurpose;
  backend: BucketBackendConfig;
  /** Set once the vault exists. Null while the bucket is configured but not yet created. */
  vaultId: string | null;
  createdAt: string;
  policy: BucketPolicy;
}

export function defaultPolicy(purpose: BucketPurpose): BucketPolicy {
  return {
    // Only a photos bucket claims the camera roll by default; the rest would be surprising.
    cameraRoll: purpose === "photos",
    wifiOnly: true,
    autoLockMinutes: 15,
    chunkSize: DEFAULT_CHUNK_SIZE,
    argon2: ARGON2_DEFAULT,
  };
}

export function createBucket(
  name: string,
  purpose: BucketPurpose,
  backend: BucketBackendConfig,
  policy: Partial<BucketPolicy> = {},
): BucketDefinition {
  return {
    id: `bkt_${toB64u(randomBytes(9))}`,
    name,
    purpose,
    backend,
    vaultId: null,
    createdAt: new Date().toISOString(),
    policy: { ...defaultPolicy(purpose), ...policy },
  };
}

/**
 * The set of buckets known to this device.
 *
 * Mutating methods validate the whole set rather than the change, because the invariants are
 * cross-bucket: one camera-roll claimant, unique names, and no two buckets pointed at the same
 * storage location. That last one is the dangerous one — two vaults writing to the same Drive
 * folder produce interleaved objects that neither key can fully read, and the damage is only
 * visible much later.
 */
export class BucketRegistry {
  private buckets: BucketDefinition[];

  constructor(buckets: BucketDefinition[] = []) {
    this.buckets = validated([...buckets]);
  }

  list(): readonly BucketDefinition[] {
    return this.buckets;
  }

  get(id: string): BucketDefinition {
    const bucket = this.buckets.find((b) => b.id === id);
    if (!bucket) throw new ObscuraError(`no such bucket: ${id}`);
    return bucket;
  }

  /** The bucket that receives camera-roll uploads, if any. */
  cameraRollBucket(): BucketDefinition | null {
    return this.buckets.find((b) => b.policy.cameraRoll) ?? null;
  }

  /** The camera roll goes to the first bucket that wants it. A second one is still a good bucket. */
  add(bucket: BucketDefinition): void {
    const taken = this.cameraRollBucket() !== null;
    this.buckets = validated([
      ...this.buckets,
      taken ? { ...bucket, policy: { ...bucket.policy, cameraRoll: false } } : bucket,
    ]);
  }

  remove(id: string): void {
    // Deliberately does not touch stored data. Removing a bucket forgets where it was, and if that
    // also deleted a year of photos it would be the worst button in the app.
    this.buckets = this.buckets.filter((b) => b.id !== id);
  }

  update(id: string, changes: Partial<Omit<BucketDefinition, "id">>): void {
    this.buckets = validated(this.buckets.map((b) => (b.id === id ? { ...b, ...changes } : b)));
  }

  /** Move the camera-roll claim, clearing it everywhere else. */
  setCameraRollBucket(id: string | null): void {
    this.buckets = validated(
      this.buckets.map((b) => ({ ...b, policy: { ...b.policy, cameraRoll: b.id === id } })),
    );
  }

  serialize(): string {
    return JSON.stringify({ version: BUCKET_REGISTRY_VERSION, buckets: this.buckets }, null, 2);
  }

  static parse(json: string): BucketRegistry {
    let root: { version?: unknown; buckets?: unknown };
    try {
      root = JSON.parse(json) as { version?: unknown; buckets?: unknown };
    } catch {
      throw new ObscuraError("bucket registry is not valid JSON");
    }
    if (root.version !== BUCKET_REGISTRY_VERSION) {
      throw new ObscuraError(`unsupported bucket registry version: ${String(root.version)}`);
    }
    if (!Array.isArray(root.buckets)) throw new ObscuraError("bucket registry has no bucket list");

    // Fill in policy fields added since the registry was written, so upgrading the app does not
    // present the user with a bucket that has no auto-lock because the field did not exist yet.
    const buckets = (root.buckets as BucketDefinition[]).map((bucket) => ({
      ...bucket,
      policy: { ...defaultPolicy(bucket.purpose ?? "files"), ...(bucket.policy ?? {}) },
    }));
    return new BucketRegistry(buckets);
  }
}

/** The same list, or an error. Checked before it is kept, so that a refused change leaves the old one. */
function validated(buckets: BucketDefinition[]): BucketDefinition[] {
  const names = new Set<string>();
  const ids = new Set<string>();
  const locations = new Set<string>();

  for (const bucket of buckets) {
    if (!bucket.name.trim()) throw new ObscuraError("A vault needs a name.");
    const key = bucket.name.trim().toLowerCase();
    if (names.has(key)) throw new ObscuraError(`There is already a vault called "${bucket.name}".`);
    names.add(key);

    if (ids.has(bucket.id)) throw new ObscuraError(`duplicate bucket id: ${bucket.id}`);
    ids.add(bucket.id);

    const location = locationKey(bucket.backend);
    if (location !== null) {
      if (locations.has(location)) {
        throw new ObscuraError("Another vault in the list is kept in the same place. Two vaults cannot share one.");
      }
      locations.add(location);
    }
  }

  if (buckets.filter((b) => b.policy.cameraRoll).length > 1) {
    throw new ObscuraError("only one bucket can receive the camera roll");
  }
  return buckets;
}

function locationKey(backend: BucketBackendConfig): string | null {
  switch (backend.kind) {
    case "folder":
      return `folder:${backend.key}`;
    case "browser":
      return `browser:${backend.directory}`;
    case "drive":
      return `drive:${backend.rootFolderName.toLowerCase()}`;
    case "local":
      return `local:${backend.root.replace(/[\\/]+$/, "").toLowerCase()}`;
    case "memory":
      // Every memory backend is its own instance, so two are never the same location.
      return null;
  }
}
