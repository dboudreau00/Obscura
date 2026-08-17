/**
 * @obscura/crypto-core — reference implementation of the OBSCURA-1 vault format.
 *
 * Normative specification: docs/CRYPTO-SPEC.md
 * The Kotlin implementation in android/core-crypto MUST agree with this one on the shared
 * test vectors in ./vectors.
 */

export * from "./types.ts";
export * from "./errors.ts";
export * from "./encoding.ts";
export * from "./kdf.ts";
export * from "./masterkey.ts";
export * from "./content.ts";
export * from "./names.ts";
export * from "./backend.ts";
export * from "./backends/drive.ts";

// NOTE: LocalFsBackend is deliberately NOT exported here. It imports node:fs, which would drag
// Node built-ins into any browser bundle that touches this package. Import it from
// "@obscura/crypto-core/node" instead.
export * from "./vault.ts";
export * from "./inplace.ts";
export * from "./zip.ts";
export * from "./takeout.ts";
export * from "./photos.ts";
export * from "./buckets.ts";
export * from "./keyring.ts";
export * from "./trash.ts";
export * from "./fsck.ts";
export * from "./oauth.ts";
export * from "./mnemonic.ts";
export * from "./exporter.ts";
export * from "./throttle.ts";
