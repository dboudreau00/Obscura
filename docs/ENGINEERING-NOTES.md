# Engineering notes

Working notes for anyone changing this code: the invariants that are not obvious from reading it,
the decisions that look arbitrary and are not, and the mistakes already made once. Read the hard
rules before touching the format.

## What this is

A Cryptomator-style client-side encrypted vault: Android app + web console + zero-knowledge server,
storing ciphertext in Google Drive. Read [RESEARCH.md](RESEARCH.md) before proposing
anything involving Google Photos.

## Hard rules

1. **Plaintext never crosses a process boundary.** Encryption happens in the Android app or in the
   browser's crypto worker. If a change would let the server or the storage provider see plaintext,
   a key, or a password, the change is wrong — no matter how much simpler it makes things.
2. **Google Photos is a source, never a target.** Photos rejects non-media uploads, and dressing
   ciphertext up as media is both a policy violation and an undurable place to keep someone's only
   copy. There is also **no API to overwrite or delete a media item** — `mediaItems.patch` edits the
   description only, and no delete endpoint exists, so the app cannot even clean up its own uploads.
   Do not re-litigate this without new evidence; the reasoning is in RESEARCH.md §2 and §3.5.
3. **In-place overwrite works on Drive, and the ordering is not negotiable.** `files.update`
   preserves the fileId, and `revisions.delete` purges the plaintext left in version history. The
   rule in `inplace.ts`: never purge until the ciphertext has been re-downloaded from the remote and
   proven to decrypt to the original hash. Purging is opt-in. Tests inject upload corruption and
   network failure specifically to prove the plaintext survives — do not weaken them.
4. **`drive.file` scope only.** It is non-restricted and covers app-created files *plus* files the
   user selects via Google Picker (including pre-existing ones — this is what enables migration). `drive` and
   `drive.readonly` are restricted scopes that trigger an annual third-party CASA security
   assessment. Never widen the scope for convenience.
5. **Never delete from Google Photos automatically.** Import is additive. Removing Google's
   plaintext copy is always an explicit, separate user action.
6. **The three crypto implementations must agree.** Any change to the format means regenerating
   vectors *and* re-running the Kotlin and C# checks. A silent divergence means Android-written
   vaults stop opening on the web.
7. **The `foss` Android variant contains no Google code.** Anything Play-specific goes in
   `src/play`, never `src/main`, so the compiler enforces it rather than a reviewer. `verify.ps1`
   scans the built APK's dex to make sure.
8. **A write that cannot be listed back is worse than a write that fails.** Refusing a name, a size,
   or a parameter is recoverable — the user sees an error and does something else. Storing an object
   no enumeration can reach is not: it consumes space, survives every integrity check, and is
   omitted from vault export while the summary reports no failure. See "The 2026-08-17 security
   pass" below for the case that established this.

## The 2026-08-17 security pass

Five findings, all of them things the code did *not* do. Every one passed review by inspection,
because the code that was there looked correct.

**Names are bounded at write time; §7.3 shortening is withdrawn.** `encryptName` refuses anything
whose stored form would exceed 250 bytes — 168 plaintext bytes for a file, 167 for a directory, via
`maxNameBytes()`. The old path aliased an over-long name to `base32(SHA-256(storedName))[0..20] +
".obs.s"` and was supposed to write the real name to a sibling object. The sibling was written by
nobody, and `.obs.s` is not a suffix `kindOf` recognises, so `list` skipped it: the file was stored,
readable by exact path, and **invisible to the file browser, to fsck, and to vault export**. Kotlin
and C# had no shortening at all, so the same name resolved to a different object per platform — the
silent layout divergence rule 6 exists to prevent, missed because no fixture has a long name.
`fsck` reports survivors as `unreachable-long-name`. Do not reintroduce shortening without both
halves, in all three implementations, with vectors.

**Argon2 parameters from an untrusted file are bounded — ceiling only, and know why.** Manifests and
key backups are both attacker-editable, and their `m`/`t`/`p` went straight to the KDF. `m =
4194304` makes every unlock allocate 4 GiB and the phone dies: a permanent lockout installed by
someone who never learned the password. The ceiling (1 GiB) is the security property. The floor is
`m >= 8` — Argon2's own minimum — and rejects *invalid*, not *weak*, on purpose: rewriting a wrap's
cost does not weaken it, it breaks it, since the KEK stops deriving. The first version of this fix
used an 8 MiB floor "because a cheap wrap is weak" and broke every test, which is what surfaced that
the reasoning was wrong. **`changePassword` must keep deriving fresh parameters rather than
inheriting the manifest's** — that is what stops an edited manifest setting the next wrap's cost.

**`decryptName` re-validates.** The tag proves a key holder wrote the name; in a shared vault that is
not "this code wrote it". Both sides check for `.`, `..`, `/`, `\`, and NUL.

**Unsealed key backups go through `parseManifest`.** The sealed path validated what it decrypted
while the unsealed path handed its manifest straight back — the weaker file getting the weaker
checking.

**The Keystore fallback keeps its flags.** `createKeyWithFallback` caught every exception and rebuilt
from a bare spec, dropping `setInvalidatedByBiometricEnrollment(true)`. Most hardware has no
StrongBox, so the fallback was the *common* path and the protection was absent on most devices. It
now catches only StrongBox unavailability and rebuilds through the same `createKey` function.

## The Reactive UI

An optional high-motion mode in the web console, off by default, toggled from the masthead and
remembered in `localStorage`. `reactive.css` holds the motion, `Reactive.tsx` the three behaviours
that genuinely need JavaScript (pointer-origin ripples, the live strength meter, text that re-runs
its entrance animation on change).

**Every rule in `reactive.css` is scoped under `[data-ui="reactive"]`.** The attribute goes on
`<html>` so portalled content — toasts, splash, info bubbles — is covered too. The scoping is the
whole contract: a toggle is only honest if switching it off restores exactly what was there before,
and an unscoped rule would quietly change the classic UI for everyone who never turned this on.

The mode is presentation only. It reads no key material and sends nothing to the worker; the
strength meter is computed from the passphrase string the controlled `<input>` already holds in
React state and then discarded.

`strength.ts` is a **typing-feedback heuristic, not a guessability estimate** — it has no
dictionary, and rates `Abcdefghijkl1!` above `correct horse battery staple 7!`. That is why its
labels are observations rather than verdicts and why nothing gates on the score. Do not reword them
into promises; if a real estimate is ever wanted, that means zxcvbn and a 400 KB dictionary in a
bundle whose pitch is auditability, which is a trade worth making deliberately or not at all.

**Entrance animations use `fill-mode: backwards`, never `both`/`forwards` — and the reason is
subtle enough to have shipped.** Fill retains the value interpolated at progress 1, and a transform
interpolated toward a missing final keyframe lands on the identity *matrix*, not on `none`. An
identity transform still creates a stacking context, so every panel permanently trapped its own
info popovers underneath the next panel — whatever z-index the popover carried, because sibling
stacking contexts paint in DOM order. `backwards` keeps the half the stagger needs (the from-state
during the delay) and retains nothing afterwards. `.panel:has(.info-pop)` in styles.css raises
whichever panel holds an open popover, so the invariant survives any future rule that turns panels
into stacking contexts again. Classic's `rise` is safe only because its last keyframe says
`transform: none` explicitly.

Two things from the source design were deliberately dropped: its Google Fonts `@import` (the console
runs under `default-src 'self'` with no `font-src`, so that request is blocked and the page just
waits) and its Tailwind + `lucide-react` dependencies (neither is in this app).

## This repository is authored on Windows, and CI runs on Linux

Two things do not survive that crossing on their own, and both are invisible locally because nothing
on Windows consults them.

**Line endings.** `.gitattributes` pins `android/gradlew` to LF. A CRLF shebang makes the kernel
look for an interpreter named `sh`, and the failure reads `bad interpreter: No such file or
directory`, which points at the wrong thing entirely.

**The executable bit.** Git records a mode, and a file committed from Windows lands as `100644`.
On the runner `./gradlew` is then found but not executable, and every Gradle job dies with
`Permission denied` and **exit code 126** — the shell's specific code for exactly this, worth
recognising on sight. It took out three of six jobs on this repository's first real CI run, having
been invisible through every local green build.

```bash
git ls-files -s android/gradlew        # want 100755, not 100644
git update-index --chmod=+x android/gradlew
```

Check the mode whenever a new executable script is added. `gradlew.bat` and `tools/verify.ps1`
do not need it — they are handed to an interpreter rather than executed directly.

## Verifying the browser, before you trust what it tells you

**The in-app Browser pane does not recalculate styles in this environment.** Setting an inline style
and reading it straight back with `getComputedStyle` returns the *old* value. It reports element
geometry and `matches()` correctly, which makes it look trustworthy, so a whole cascade can be
"debugged" against readings that were never live — CSS that works perfectly will appear not to
apply, in ways that look exactly like a specificity bug.

Before diagnosing any CSS through a headless surface, run the one-line control:

```js
const before = getComputedStyle(el).color;
el.style.color = "rgb(1, 2, 3)";
getComputedStyle(el).color === "rgb(1, 2, 3)"; // false ⇒ the instrument is lying, stop
```

When it fails, drive real Chrome over CDP (`--remote-debugging-port=9222`) instead, and capture with
`Page.captureScreenshot` rather than a screen grab.

## Verifying

```powershell
pwsh tools/verify.ps1          # everything, including the cross-check and the APK build
pwsh tools/verify.ps1 -SkipAndroidApp
pwsh tools/verify.ps1 -SkipKotlin
```

```bash
npm run test -w @obscura/crypto-core    # 77 tests
npm run test -w @obscura/server         # TOTP vs RFC 4226/6238 vectors
npm run vectors -w @obscura/crypto-core # regenerate — must be a no-op unless the format changed
```

**Do not claim the crypto works without running the Kotlin vector check.** TypeScript tests passing
only proves TypeScript is self-consistent.

`verify` **builds before it typechecks or tests**, and that ordering is not cosmetic — it is
`build && typecheck && test`, in that order, for two independent reasons:

- `crypto-core` resolves through `dist/`, not `src/`. On a tree that has never been built the web
  typecheck cannot find `@obscura/crypto-core` at all, and reports a dozen `TS2307`s plus a cascade
  of implicit-`any`s that look like type errors and are not.
- `apps/server/test/static.test.ts` points `OBSCURA_STATIC_DIR` at `apps/web/dist` and asserts the
  console is actually served. Without the web build it 404s.

A working tree hides both, because the output is already there from last time. They only appear on a
fresh clone — which is to say, on somebody else's machine. CI runs the same order for the same
reason; do not "group the build at the end" again.

The web `typecheck` is plainly `tsc -p tsconfig.json --noEmit`. It previously tried `tsc -b --noEmit
false --emitDeclarationOnly false` first and fell back on failure, which was wrong twice over: the
tsconfig sets `allowImportingTsExtensions`, so that invocation can only ever fail with `TS5096` —
and on its way to failing it **emitted JavaScript next to the sources**, fifteen `.js` files in
`src/` whose imports still ended in `.ts`. Do not reintroduce an `--noEmit false` override; a
typecheck must not write anything.

## Environment on this machine (as of 2026-08-11)

- Node 24 at `C:\Program Files\nodejs\node.exe`; npm works, registry reachable.
- **No standalone JDK.** Use Android Studio's bundled JBR:
  `C:\Program Files\Android\Android Studio\jbr\bin\java.exe` — **JDK 25**, which is what forces the
  version choices below.
- **Android SDK installed** at `%LOCALAPPDATA%\Android\Sdk` (platforms 36 and 37.0, build-tools
  36.0.0 and 37.0.0, platform-tools). Set `ANDROID_HOME`; there is deliberately **no
  `local.properties`** — it is machine-specific and lint flags its path escaping, so the env var is
  the supported route.
- Build with the wrapper: `cd android && ./gradlew :app:assembleDebug`. Gradle 9.7.0, pinned by
  SHA-256 in `gradle/wrapper/gradle-wrapper.properties`.

### The Android version constraints are tight — do not "tidy" them

- **JDK 25 is the only JDK here.** Gradle 9.7 is the first line that runs on it. AGP 9.3.0 needs
  Gradle 9.5+. That triple is load-bearing.
- **AGP 9.0+ applies Kotlin itself.** Adding `org.jetbrains.kotlin.android` is now a hard error.
  `org.jetbrains.kotlin.jvm` is still needed for `:core-crypto`.
- **`android { kotlinOptions { … } }` is gone** in AGP 9 — use the top-level `kotlin { compilerOptions { … } }`.
- **The Compose compiler comes from Kotlin**, via `org.jetbrains.kotlin.plugin.compose`. Do not
  re-add `composeOptions.kotlinCompilerExtensionVersion`.
- **`:core-crypto` must not declare `jvmToolchain(17)`.** There is no JDK 17 installed, and Gradle
  would try to download one. It compiles with 25 and targets 17 via `options.release`.
- **compileSdk 37 is forced by AndroidX** (lifecycle 2.11 demands it). targetSdk stays at 36 on
  purpose: raising it opts users into new runtime behaviour that has never been tested on a device.

## Format gotchas

- Content header is exactly 92 bytes; payload layout is
  `fileKey[0..32) nonceSeed[32..40) plaintextSize[40..48) chunkSize[48..52)`. Getting those offsets
  wrong produces a header that decrypts but yields nonsense — check against the vectors, not by eye.
- `ciphertextSize = 92 + n + 16 * max(1, ceil(n / chunkSize))`. An empty file is 108 bytes.
- Filenames are **deterministic** (GCM-SIV) so lookup works without decrypting a directory. Do not
  "fix" this by adding a random nonce — it would break every lookup path.
- Files end `.obs`, directory pointers end `.obsd`. Directory markers (`.dir`) are neither and must
  be skipped when listing.
- Password normalisation is NFKC on **both** platforms. Dropping it on one side means a password
  typed on the phone will not open the vault on the web.
- `crypto.getRandomValues` throws above 64 KiB — `randomBytes` chunks around it. Do not simplify it
  back.

## TypeScript conventions

`crypto-core` and `server` run under Node's native type stripping, so **only erasable syntax**: no
enums, no parameter properties (`constructor(private x)`), no namespaces. `tsc` enforces this via
`erasableSyntaxOnly`. Relative imports carry the `.ts` extension and are rewritten on emit by
`rewriteRelativeImportExtensions`.

## Auth: keep the two layers separate

- **Vault unlock** = password / passkey-PRF / device key / recovery code. Pure crypto, offline, the
  server is not involved.
- **Account access** = passkey, or password + TOTP. Server-enforced, guards metadata and sync.

TOTP **cannot** gate decryption — a 6-digit time-derived code is not key material, and any design
that pretends otherwise either hands the server a KEK input or just stores another file next to the
vault. See [AUTH.md §2.3](AUTH.md#why-totp-is-not-a-key-factor). Label MFA honestly in the
UI: "protects your account", not "protects your files".

## Packaging rule

`@obscura/crypto-core` has two entry points. The root is **browser-safe**; `./node` holds anything
importing `node:*` (currently `LocalFsBackend`). Exporting a Node-only module from the root drags
`node:fs` into the web bundle and breaks the Vite build — the split exists because that already
happened once.

## Where code lives, and why

`android/core-crypto` is **pure JVM and must stay that way** — no Android imports, no coroutines.
That is the only module that can be compiled and tested on this machine, so anything
platform-independent belongs in it: the vault layer, the manifest parser, the JSON reader, and the
Drive client all moved down there for exactly that reason. `:app` keeps Android API glue only
(Compose, MediaStore, WorkManager, Keystore, Media3) and wraps every `:core-crypto` call in
`withContext(Dispatchers.IO)`.

Consequently `StorageBackend` in Kotlin is **blocking, not `suspend`**. Making it `suspend` would
drag the vault back into the untestable module. Threading policy is `:app`'s job.

## Listing order is normative

`Vault.list` sorts by **code point**, not `localeCompare`. Collation varies by host locale and ICU
version, so a locale-aware sort had the browser and the phone returning the same directory in
different orders — the whole-vault fixture caught it. Presentation order is a UI concern.

## The desktop port

`desktop/` is .NET 9: `Obscura.Core` (a third implementation of OBSCURA-1), `Obscura.Desktop`
(Avalonia UI), and `Obscura.Vectors` (the vector runner). Notes that will otherwise be rediscovered
the hard way:

- **`Obscura.Vectors` is a console app, not a test project.** Smart App Control is enforced on this
  machine and `dotnet test` finds zero tests in any project under it. A plain executable returning a
  non-zero exit code works everywhere.
- **NuGet is unreachable from the sandbox**; everything restores from the local package cache.
  `NU1900` ("could not check for vulnerabilities") is therefore excluded from
  `TreatWarningsAsErrors` — the real advisory codes NU1901-NU1904 are still errors.
- **BouncyCastle supplies Argon2id and AES-GCM-SIV**; neither exists in the BCL. AES-GCM, SHA-256
  and HKDF come from the BCL and are hardware-accelerated.
- **`InvariantGlobalization` is load-bearing**, not tidying: vault listings sort by code point, and
  the whole reason that is normative is that locale-aware sorting had two implementations returning
  the same directory in different orders.
- **Use `InitializeComponent()`, not `AvaloniaXamlLoader.Load(this)`** in a window's constructor.
  The loader inflates the XAML but does not bind `x:Name` fields, so every named control stays null.
- **A `Border` does not clip its child.** A paragraph that measures wider than its card paints
  straight through the border; constrain the measure (`MaxWidth` on the screen container) rather
  than hunting the overflow.

## The two levels of cross-implementation check

- `vectors/{keywrap,content,filename,dirhash}.json` — primitives. Necessary, not sufficient.
- `vectors/vault.json` — a **complete vault**, opened by both implementations, asserting the same
  tree, the same file bytes, the same sizes, and the same ranged reads. This is the one that catches
  layout divergence, which is silent: the phone writes a vault the browser cannot list, and nobody
  finds out until a user's photos are already in it.

Regenerate with `npm run vectors -w @obscura/crypto-core`; it must be a no-op unless the format
changed. Then re-run the Kotlin side.

## Deleting is soft by default

`Vault.deleteFile` requires an explicit `{ permanent: true }` and application code should almost
never call it. Use `moveToTrash` from `trash.ts`. In a vault only the user can read, a mistaken
delete has no support ticket behind it — Drive gives 30 days to change your mind and Photos 60, and
offering zero is worse than the thing this replaces.

Nothing in the trash expires on a timer the user did not set. `emptyTrash({ olderThanMs })` exists,
but scheduling it is the caller's deliberate choice, because "it expired while I was away" is not a
recoverable answer either.

## Changing a password does not re-key

`changePassword` re-wraps the same master key. It cannot do more: every filename and every chunk is
derived from that key, so changing it would mean rewriting the whole vault. The consequence must be
stated in the UI and is: **anyone who already copied the vault folder can still open it with the old
password.** Cryptomator and Proton Drive behave the same way. The honest remedy for a genuinely
compromised password is a new vault and a fresh upload — do not let copy imply otherwise.

## Not built yet

Postgres · Room/SQLCipher local index · WebAuthn browser E2E · Google Picker for selecting existing
Drive files to migrate · on-device Keystore/biometric testing (the emulator has no real secure
element).

`:app` now builds (debug and release, lint clean) but **has never run on a device**. "It compiles"
is not "it works": nothing in `:app` has been exercised at runtime — no `MediaStore` cursor, no real
Keystore/TEE, no permission dialog. Keep the README build-state table honest about that distinction;
it is the single easiest thing in this project to overclaim.
