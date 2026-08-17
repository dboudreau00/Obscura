# Obscura — Roadmap

Ordered by what unblocks the most downstream work. The crypto core is done and cross-verified;
everything below is the product around it.

> **Status, August 2026.** Every phase below is built. The Android app compiles and boots on an
> emulator; the server has an operational surface and a one-container self-host path; CI runs the
> whole gate.
>
> What remains is contact with reality, and the distinction matters: **nothing has ever talked to
> Google, and nothing has run on real phone hardware.** The emulator has no secure element, so
> Keystore/StrongBox, biometrics, and a populated `MediaStore` are all still untested. The format
> has had no independent review. Everything that *is* verified was deliberately moved down into
> `:core-crypto` so it could be.

## Phase 1 — Make it store real files — **done**

1. ~~**Google Drive backend.**~~ `drive.file` only. Flat `d/XX/YYY…/name` paths mapped onto
   lazily-created Drive folders with a hard path→fileId cache; resumable uploads; `alt=media` +
   `Range` reads. Built twice — TypeScript (`crypto-core/src/backends/drive.ts`) and Kotlin
   (`core-crypto/DriveBackend.kt`) — and both run the same conformance suite as `MemoryBackend`.
2. ~~**Local filesystem backend.**~~ Makes the product usable offline and testable without Google
   credentials.
3. ~~**Bucket model.**~~ `crypto-core/src/buckets.ts`. Separate vaults with unrelated keys, one
   camera-roll claimant, and a guard against two buckets sharing a storage location. The registry is
   browser-local and never synced — bucket names are exactly the metadata the server must not learn.
4. ~~**Encrypt-my-existing-Drive migration.**~~ Verify-before-destroy, purge opt-in, and a UI that
   says "removed from your Drive" rather than "erased from Google's servers".
   - *Still manual:* Drive file IDs are pasted in. Google Picker integration would replace that, and
     is what grants `drive.file` access to files the app did not create.

> **Priority note (from RESEARCH.md §3.6):** deleting from Google Photos leaves plaintext readable
> for up to ~8 months (60-day trash, then ~2 months in active systems and up to 6 months in
> backups). Nothing can shorten the backup tail. A photo encrypted *before* upload has no tail at
> all — so for a privacy-motivated user, **the camera-roll watcher matters more than the import
> paths**. Sell migration as "stop the bleeding", not "clean up the past".

## Phase 2 — Android

Split by what is verified on the JVM versus what only a device can exercise.

**Verified (pure JVM, in `:core-crypto`):**

5. ~~**Vault layer, manifest parser, JSON reader, Drive client.**~~ Moved down from `:app`
   specifically so they could be compiled and tested. 127 checks, including the whole-vault fixture
   and the Drive client against a real HTTP server.
6. ~~**Ranged decryption** (`ObscuraVault.readRange`)~~ — the arithmetic behind seekable playback,
   asserted against fixtures shared with the TypeScript side.
7. ~~**Get `./gradlew :app:assembleDebug` to run at all.**~~ AGP 9.3 / Gradle 9.7 / Kotlin 2.2.20,
   compileSdk 37, targetSdk 36. The release build passes R8 with resource shrinking (20 MB →
   4.7 MB) and lint reports zero errors. `:core-crypto:test` is now the CI gate, replacing a
   hand-maintained `kotlinc` invocation that silently skipped any file nobody remembered to add.

**Runs on an emulator; untested on real hardware (Android API glue, in `:app`):**

8. ~~**Vault unlock UI**~~ — wired to the real manifest, distinguishes "no vault here" from "wrong
   password", and auto-locks on screen-off and on backgrounding. `DeviceKeyStore` biometric
   enrolment must still handle `KeyPermanentlyInvalidatedException` by falling back to password
   rather than crashing — untestable without real hardware.
9. ~~**Camera-roll watcher**~~ — `MediaStore` + `ContentObserver`, WorkManager with
   unmetered/charging constraints, and a `dataSync` foreground service with a progress
   notification that says how many, never which. Must still be checked against Android 14's
   partial media grant on a real device.
10. **Media3 `DataSource`** — thin adapter over `readRange`.

**Not started:**

11. **Run it on real hardware.** The single largest gap. An emulator has no secure element, so
    Keystore/StrongBox, biometric enrolment and invalidation, and a populated `MediaStore` have
    never been exercised — nor has an OAuth consent screen.
12. **Encrypted local index** — Room + SQLCipher, keyed from Keystore. Treat it as a cache: a full
    vault walk must always be able to rebuild it.

## Phase 3 — Import paths — **done**

13. ~~**Google Photos Picker import.**~~ No restricted scopes. Note the API withholds location data
    entirely, which the UI states rather than buries.
14. ~~**Takeout importer.**~~ Streaming ZIP64 reader, sidecar matching (constructed names *and* a
    `title` fallback for the mangled ones), content-hash dedupe so album copies do not triple
    storage, and checkpoints written into the vault so an interrupted import resumes anywhere.
15. ~~**Post-import UX.**~~ States plainly that originals remain in Google Photos, and gives the real
    deletion timeline. Nothing is ever deleted from Google automatically.

## Phase 4 — Harden the server

16. ~~**WebAuthn.**~~ `@simplewebauthn/server`, PRF-capability tracking, cloned-authenticator
    detection. No browser end-to-end test — that needs real hardware.
17. ~~**Sessions.**~~ Short access tokens, rotating refresh tokens, reuse detection that revokes the
    whole family.
18. ~~**Rate limiting**~~ per docs/AUTH.md §4.
19. ~~**Self-host packaging.**~~ One container serving the API and the console, with a compose file,
    a non-root read-only runtime, and a readiness healthcheck. CI builds the image and probes it.
20. ~~**Operational surface.**~~ Liveness vs readiness, structured JSON logs with request ids,
    Prometheus metrics carrying no user identifiers, full security-header set, graceful shutdown,
    an audit log the user can read, and account export/deletion.
21. **Postgres** — currently SQLite via `node:sqlite`, which is the right shape for a personal or
    small-team deployment. The schema must preserve the invariant that nothing stored could decrypt
    user data.

## Phase 5 — Web console — **done**

22. ~~Vault browser with upload/download, drag-and-drop (including dropped folders), search, and undo after delete.~~ Thumbnails still missing.
23. ~~Key-wrap management: enrol passkey, TOTP, backup codes, change password, rotate recovery code, revoke a wrap.~~
24. ~~Passkey unlock via the WebAuthn PRF extension~~, with feature detection and an honest fallback
    when the authenticator does not support PRF.
25. ~~Import and bucket management.~~

## Phase 6 — Vault lifecycle — **done**

26. ~~**Change password, rotate the recovery code, enrol and revoke unlock methods.**~~ Re-wraps the
    same master key; refuses to remove the last way in, or to leave a vault reachable only from a
    device key. The UI states plainly that a password change is not retroactive.
27. ~~**Trash.**~~ Soft delete with restore, age-bounded purge, and recovery of objects orphaned by
    a crash between the move and the index write. Moves are metadata operations where the backend
    supports them, so trashing a 4 GB video costs one request.
28. ~~**Integrity check.**~~ Walks the encrypted tree against the stored objects: truncation,
    foreign objects, dangling folders, unreferenced blobs. Reports by default; only missing folder
    markers are auto-repairable, because a wrong guess destroys the only copy.
29. ~~**Google OAuth with PKCE.**~~ Replaces pasting an access token by hand. Public client, no
    secret, offline access so a long import survives the hour, and one shared refresh across
    concurrent callers.

## Before any public release

- [ ] **Freeze the format and get an independent review.** Two implementations agreeing proves they
      match each other, not that the design is sound.
- [ ] Recovery-code flow tested with people who are not the author — this is where irreversible data
      loss will actually come from, not from the cipher.
- [ ] Verify `drive.file` is still non-restricted under current Google policy.
- [ ] Play Store review pass: minimum scopes, clear data-safety disclosure.
- [x] ~~Fuzz the format parser.~~ Done: `test/fuzz.test.ts` plus the Kotlin manifest checks. A
      malicious `vault.obscura.json` or truncated header may throw and may do nothing else — about
      1,800 mutations, and every escape is an `ObscuraError`, never a `TypeError` or a hang. It
      found two real bugs: `JSON.parse("null")` dereferenced in the sidecar parsers, and an
      unvalidated `chunkSize` that would hang or exhaust memory on write.
- [ ] Decide on file-size padding. Right now sizes leak; for a photo vault that is a meaningful
      fingerprint, and retrofitting padding after launch is a format break.

## Deliberately out of scope for v1

- Sharing between users (needs public-key infrastructure per bucket)
- Multi-user or team vaults
- Duress/decoy vaults — worth revisiting; `XaultWallet` and `Veilmint` in this workspace both
  implement the pattern
- iOS
