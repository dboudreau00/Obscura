# Obscura — Architecture

## 1. Shape of the system

```
┌────────────────────────┐        ┌────────────────────────┐
│  Android app (Kotlin)  │        │  Web console (React)   │
│  • camera-roll watcher │        │  • Takeout import      │
│  • browse / open       │        │  • browse / upload     │
│  • biometric unlock    │        │  • device & key mgmt   │
│                        │        │                        │
│  core-crypto (Kotlin)  │        │  crypto-core (TS/WASM) │
└───────────┬────────────┘        └───────────┬────────────┘
            │  ciphertext only                │  ciphertext only
            ├─────────────────┬───────────────┤
            ▼                 ▼               ▼
   ┌────────────────┐  ┌─────────────┐  ┌──────────────────┐
   │ Google Drive   │  │ Local / SD  │  │ Obscura server   │
   │ (drive.file)   │  │ WebDAV / S3 │  │ ZERO-KNOWLEDGE   │
   │                │  │             │  │ accounts, MFA,   │
   │ opaque blobs   │  │             │  │ wrapped keys,    │
   │ opaque names   │  │             │  │ device registry  │
   └────────────────┘  └─────────────┘  └──────────────────┘
```

Two properties define the system, and everything else is a consequence:

1. **Plaintext never crosses a process boundary.** Encryption happens in the app or in the browser
   tab. The server and the storage provider only ever hold ciphertext.
2. **The storage backend is dumb.** It needs `put`, `get` (with byte ranges), `list`, `delete`,
   `stat`. Anything that can do that can be a backend — which is what keeps Obscura from being
   hostage to one vendor's API policy.

---

## 2. Buckets

A **bucket** is the user-facing unit: a named, independently-keyed vault bound to one backend.

```
Bucket {
  id, name, icon
  backend:  { kind: 'googleDrive' | 'local' | 'webdav' | 's3', config }
  vaultId               // its own master key — buckets are cryptographically independent
  policy: {
    autoBackup:   boolean          // camera roll feeds this bucket
    wifiOnly:     boolean
    chargingOnly: boolean
    keepOriginal: boolean          // leave the source file on device / in Photos after import
    include:      MediaFilter[]    // images, videos, screenshots, specific folders
  }
}
```

"Dynamically sized" is inherent rather than a feature: chunked encryption means nothing is
preallocated and there is no container to resize. A bucket occupies exactly the size of its contents
plus 92 bytes per file and 16 bytes per 256 KiB chunk — about 0.006% overhead on large media.

Cryptographic independence is the point of separating them. Compromising the Photos bucket's password
does not touch the Documents bucket, because they do not share a master key.

---

## 3. Sources vs targets

This separation is the direct output of the research (`RESEARCH.md` §4) and is enforced in the type
system, not merely by convention.

**Sources** (read plaintext in) — `SourceConnector`
- Camera roll (Android `MediaStore`)
- Device file picker (Android SAF / browser file input)
- Google Photos **Picker API** — user-selected items only; bulk library enumeration no longer exists
- Google Takeout archive import (web console; streamed, encrypted client-side)
- Google Drive plaintext import (`drive.file`-created files only)

**Targets** (write ciphertext out) — `StorageBackend`
- Google Drive
- Local / SD card
- WebDAV
- S3-compatible

**Google Photos is a source and is never a target.** `RESEARCH.md` §2 explains why in detail: Photos
rejects non-media uploads, and disguising ciphertext as media is both a policy violation and an
undurable place to keep the only copy of someone's data.

---

## 4. Local index

Resolving a path by walking encrypted directory objects costs one round trip per level. Fine once,
unusable for a gallery scroll. So each client keeps a local index:

- **Android:** Room, in an SQLCipher-encrypted database, keyed from a Keystore-held key.
- **Web:** IndexedDB, holding only decrypted metadata for the current session, cleared on lock.

The index is a **cache, not a source of truth** — the vault in the backend is authoritative, and the
index can always be rebuilt by a full walk. It stores: virtual path, `dirId`, encrypted object name,
sizes, timestamps, thumbnail reference, sync state.

Thumbnails are generated on-device and stored as ordinary small encrypted objects in the vault under
a `thumbs/` directory ID, so a second device gets thumbnails without re-downloading originals.

---

## 5. Sync

Deliberately simple: this is a personal backup tool, not a collaborative filesystem.

- **Upload:** enqueue → encrypt to a temp file → resumable upload → verify size → commit to index.
  Idempotent by content hash, so an interrupted upload retries cleanly rather than duplicating.
- **Download:** byte-range request → decrypt chunk by chunk → stream to the consumer. Video seeking
  maps a plaintext offset to a ciphertext offset directly (`contentRange()` in `crypto-core`).
- **Conflicts:** last-writer-wins, with the loser preserved as `name (conflict 2026-08-11).ext`.
  Nothing is silently discarded.
- **Deletes:** tombstoned locally for 30 days before the remote object is removed, so an accidental
  delete on one device is recoverable.

---

## 6. Server

Deliberately small. It exists for account identity, MFA, device coordination, and eventually sharing.

```
POST /v1/auth/register            begin account creation
POST /v1/auth/webauthn/*          passkey registration + assertion
POST /v1/auth/login               password + TOTP fallback path
POST /v1/auth/totp/*              enrol / verify / backup codes
POST /v1/auth/refresh             rotating refresh tokens, reuse detection

GET  /v1/vaults/:id/keywraps      MFA-gated; returns opaque wrapped blobs
PUT  /v1/vaults/:id/keywraps/:wid add or replace a wrap (opaque to the server)
DEL  /v1/vaults/:id/keywraps/:wid revoke a wrap

GET  /v1/devices                  list enrolled devices
POST /v1/devices/handoff          relay an E2EE key-handoff blob (5-min TTL, single fetch)
DELETE /v1/devices/:id            revoke a device
```

### <a id="threat-model"></a>Threat model

**A fully compromised Obscura server yields:** account emails, device names, timestamps, bucket names
and sizes, and *wrapped* key blobs. It does **not** yield plaintext, master keys, or the ability to
decrypt anything — the wraps are only attackable by brute-forcing an Argon2id-hardened password
offline, which is exactly why fetching them is MFA-gated.

**A compromised Google account yields:** ciphertext blobs with opaque names, plus file sizes, object
counts, and access timestamps. Not contents, not filenames, not folder structure.

**A compromised unlocked device yields:** everything in that vault. No client-side design defends
against this; auto-lock, `FLAG_SECURE`, and short timeouts reduce the window.

Self-hosting the server must be a first-class supported configuration, not an afterthought — for a
tool whose premise is distrusting a large provider, "trust our server instead" is not a coherent
pitch. It ships as a single container with Postgres.

---

## 7. Android app

| Concern | Choice |
|---|---|
| UI | Jetpack Compose, Material 3 |
| DI | Hilt |
| Async | Coroutines + Flow |
| Local DB | Room + SQLCipher |
| Background | WorkManager + a `dataSync` foreground service for long uploads |
| Auth | Credential Manager (`GoogleSignIn` is deprecated), `AuthorizationClient` for Drive scopes |
| Crypto | `core-crypto` module — BouncyCastle (`GCMSIVBlockCipher`) + JCA AES-GCM + Argon2 |
| Media | `MediaStore` + `ContentObserver`; Media3/ExoPlayer with a custom `DataSource` that decrypts |

Module layout:

```
android/
  app/           UI, navigation, DI wiring
  core-crypto/   OBSCURA-1 implementation — pure Kotlin/JVM, no Android deps, vector-tested
  core-data/     Room entities, repositories, sync engine
  backend-drive/ Google Drive StorageBackend
  feature-*/     vault browser, importer, settings
```

`core-crypto` having no Android dependencies is deliberate: it runs under plain JUnit on the JVM, so
the shared test vectors execute in CI without an emulator.

---

## 8. Web console

Vite + React + TypeScript. A SPA rather than an SSR app, because server-side rendering is
architecturally wrong here — the server must never be in a position to touch plaintext, and an SSR
framework invites exactly that mistake.

Crypto runs in a **Web Worker** so encrypting a Takeout archive does not freeze the tab, using
`packages/crypto-core` directly (the same code the tests cover). Large imports stream via the File
System Access API and checkpoint progress, so a 60 GB Takeout does not have to complete in one sitting.

---

## 9. Repository layout

```
Obscura/
├─ docs/                      RESEARCH, CRYPTO-SPEC, AUTH, ARCHITECTURE, ROADMAP
├─ packages/
│  └─ crypto-core/            TypeScript OBSCURA-1 reference implementation + vector generator
├─ apps/
│  ├─ server/                 zero-knowledge API (Fastify)
│  └─ web/                    console (Vite + React)
├─ android/                   Gradle multi-module app
└─ tools/verify.ps1           one command that checks the whole repo
```

---

## 10. Build state

| Component | State | Verified locally? |
|---|---|---|
| `packages/crypto-core` | Implemented, 35 unit tests, vectors generated | ✅ tests pass |
| `android/core-crypto` | Kotlin OBSCURA-1 implementation | ✅ **37/37 cross-implementation vectors pass** |
| `apps/server` | Routes, in-memory store, RFC-verified TOTP | ✅ typechecks, boots, 14 tests pass |
| `apps/web` | Vite + React + crypto Web Worker | ✅ builds (worker bundles to 44 KB) |
| `android/app` | Manifest, Gradle, Keystore bridge | ❌ needs the Android SDK; UI not built |
| Google Drive backend | Interface defined, adapter not written | — |
| Photos Picker / Takeout import | Designed, not written | — |

**The load-bearing result:** the Kotlin and TypeScript implementations agree byte-for-byte on all 37
vectors — Argon2id, AES-GCM, AES-GCM-SIV, HKDF, HMAC-SHA256, Base32, and Unicode filenames. A vault
written by one opens in the other, which everything else in this architecture assumes.

`android/core-crypto` compiles and passes under a plain JVM using Android Studio's bundled JDK 25
and Kotlin 2.3.10 — no Android SDK required, which is exactly the payoff for keeping that module
free of Android dependencies. `android/app` has never been built or run on a device.
