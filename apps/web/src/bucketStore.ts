/**
 * Browser-local bucket registry.
 *
 * `localStorage`, deliberately — **not** the server. The registry holds bucket names, purposes, and
 * Drive folder names, which is exactly the metadata the zero-knowledge design promises not to hand
 * over. A bucket called "medical" is a fact about the user; storing it server-side would quietly
 * undo the pitch. The cost is that a new device starts empty and the user re-adds their buckets,
 * which is a trade worth making and worth stating in the UI.
 */

import { BucketRegistry, type BucketDefinition } from "@obscura/crypto-core";

const STORAGE_KEY = "obscura.buckets.v1";

export function loadRegistry(): BucketRegistry {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return new BucketRegistry();
  try {
    return BucketRegistry.parse(raw);
  } catch {
    // A registry we cannot parse must not lock the user out of the app. Their vaults are unaffected
    // — the registry only records *where* they are, and re-adding a bucket with the same folder
    // name reconnects it with nothing lost.
    return new BucketRegistry();
  }
}

export function saveRegistry(registry: BucketRegistry): void {
  localStorage.setItem(STORAGE_KEY, registry.serialize());
}

/** Remember which bucket the user was last working in, so a reload does not dump them at square one. */
export function loadActiveBucketId(): string | null {
  return localStorage.getItem(`${STORAGE_KEY}.active`);
}

export function saveActiveBucketId(id: string | null): void {
  if (id) localStorage.setItem(`${STORAGE_KEY}.active`, id);
  else localStorage.removeItem(`${STORAGE_KEY}.active`);
}

/** Worker backend config for a bucket. Access tokens are per-session and never persisted. */
export function backendConfigFor(
  bucket: BucketDefinition,
  accessToken: string,
): { kind: "memory" } | { kind: "drive"; accessToken: string; folderName?: string } {
  if (bucket.backend.kind === "drive") {
    return { kind: "drive", accessToken, folderName: bucket.backend.rootFolderName };
  }
  return { kind: "memory" };
}
