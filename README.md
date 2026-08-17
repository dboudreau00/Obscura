# Obscura

Client-side encrypted vault for Google Drive, with camera-roll backup on Android, a browser console,
and a desktop app. Cryptomator-style: your files are encrypted on your device, and Google stores
nothing but opaque blobs with opaque names.

<p align="center">
  <img src="docs/screenshots/android-splash.png" width="240" alt="Obscura's splash screen: a gold padlock with a combination dial on near-black" />
</p>

> **Status: v0.5 — pre-alpha, unaudited, never connected to Google.** The format is complete and
> verified across three independent implementations. The apps are built, run, and have been driven
> end to end. What is missing is contact with reality: no Google credentials have ever been used,
> and nothing here has had an independent security review. Do not put data in this that you cannot
> afford to lose. **If you want a vault today, use [Cryptomator](https://cryptomator.org)** — it is
> audited, mature, and mounts as a real drive.

---

## What it looks like

Three clients, one design, one format. The mark is a padlock whose mechanism actually moves: the
shackle swings on its right leg, the dial turns while Argon2id is deriving your key, and the driver
pins drop clear at the shear line when the vault opens. That mapping is the point — a spinner says
"wait", a lock working through its pins says *what* is being waited on.

### The browser console

![The Obscura web console](docs/screenshots/web-console.png)

Storage, bucket, vault — three numbered steps, and the gold marks the one thing you can do next.
Everything is encrypted in a Web Worker before a byte goes anywhere.

![The file browser](docs/screenshots/web-files.png)

#### Reactive UI

A toggle in the masthead switches on a higher-motion interface: panels stagger in, buttons take a
ripple from the point you pressed, the status line cross-fades when it changes, and a strength meter
tracks a new passphrase as you type, its colour travelling red → amber → gold.

![The Reactive UI, with the live strength meter](docs/screenshots/web-reactive.png)

It is a **preference, not a redesign** — off by default, remembered across reloads, and every rule
scoped under `[data-ui="reactive"]` so switching it off restores the classic interface exactly. It
also changes nothing below the surface: no key material, no worker traffic, no new dependency.

The strength meter deserves a caveat, because meters like it routinely overclaim. It counts length,
case mixing, digits, symbols and distinct characters — it has no dictionary, so it cannot know that
`Abcdefghijkl1!` (which it scores **92**) falls far sooner than `correct horse battery staple 7!`
(which it scores **88**). The labels are therefore written as observations — "Long, varied,
unusual" — rather than verdicts, and a low score never blocks anything. The vault's real defence is
Argon2id at 64 MiB, not a number in the corner of a text field.

### The recovery phrase, shown once

![24-word recovery phrase](docs/screenshots/web-recovery-phrase.png)

24 BIP-39 words carrying the same 256-bit secret as the short base32 code. Words fail loudly: a
misspelling is not in the list, and a swapped pair fails the checksum. A mistyped character in a
base32 code fails silently, on the day you need it.

Then you are quizzed on three of them, because a checkbox saying "I saved it" is a checkbox:

![Confirming three words](docs/screenshots/web-phrase-quiz.png)

### Android

| Storage | Unlock | Backup |
|---|---|---|
| ![Storage setup](docs/screenshots/android-storage.png) | ![Unlock](docs/screenshots/android-unlock.png) | ![Camera-roll backup](docs/screenshots/android-backup.png) |

The Google Drive button is *greyed*, not hidden, with the reason underneath: this is the
Google-free build, and an absent control reads as a feature that does not exist rather than one you
have opted out of.

### Desktop

![The Avalonia desktop app](docs/screenshots/desktop-files.png)

Avalonia on .NET 9, opening a vault the *C# implementation* created — and which the phone and the
browser can both read.

---

## The Google Photos answer, up front

The research (**[docs/RESEARCH.md](docs/RESEARCH.md)**) is settled:

- **Google Drive: yes** — and further than just storing new files. `files.update` swaps a file's
  bytes for ciphertext while keeping the same fileId, links and permissions, and `revisions.delete`
  purges the plaintext left in version history. Combined with the Google Picker, **you can encrypt
  what is already in your Drive**, with no restricted scopes.
- **Google Photos: no, and not fixably.** Photos rejects non-media uploads, there is no endpoint to
  overwrite a media item, and no delete endpoint at all — an app cannot even remove its own
  uploads. Reading an existing library via API ended when Google removed the broad `photoslibrary`
  scopes on 31 March 2025.
- **Deleting from Photos has an ~8-month tail.** 60 days in the trash, then ~2 months in active
  systems and up to 6 months in backups. Nothing shortens the backup portion.

So Photos is an **import source, never a storage target**, and the corollary is why the phone app
exists: a photo encrypted *before* it is ever uploaded has no tail at all.

---

## Rate limiting, and the one place it works

This deserves stating plainly, because "rate limiting" is what people reach for when they hear
"brute force" and it is the wrong tool for most of this.

**An offline file cannot be rate limited.** Once somebody holds a copy of your vault manifest or a
key backup, they guess passwords against it at their hardware's speed. No counter, lockout or server
is in their way — they are not calling your code. That is a property of files.

So the defences are layered by what each one can actually do:

| Where | Defence | What it actually stops |
|---|---|---|
| A stolen key backup | **Sealed** under Argon2id at **512 MiB, ~seconds per guess** | Nothing stops the attempt; each guess costs ~8× a guess against the vault, on memory-hard, GPU-hostile terms |
| A stolen key backup | Sealed under the **recovery phrase** instead | There is no password to guess — 256 bits of entropy |
| The server's key-wrap endpoint | MFA gate + 30 reads/hour + audit log | A compromised session cannot quietly enumerate key material *before* it is exfiltrated |
| Someone typing into your unlocked laptop | Backoff after 3 failures, 1s → 60s | The borrowed-device case, which Argon2id alone leaves at thousands of guesses per hour |

![Sealing a key backup](docs/screenshots/web-key-backup.png)

The sealed backup is a cross-implementation format, not three that share a filename — a backup
sealed on the desktop opens on the phone, and that is [tested](#interoperability).

![Sealing on Android](docs/screenshots/android-seal-backup.png)

---

## What actually works right now

`pwsh tools/verify.ps1` → **ALL CHECKS PASSED**
(255 crypto tests · 59 server tests · 212 Kotlin checks · 98 C# vector checks · web build · both
Android variants + lint · desktop build · secret scan). CI runs the same gate on every push —
[.github/workflows/verify.yml](.github/workflows/verify.yml).

| Component | State | Verified |
|---|---|---|
| **OBSCURA-1 format** — chunked AES-256-GCM, GCM-SIV filenames, hashed directory tree | Complete | ✅ 255 tests |
| **TypeScript implementation** (`packages/crypto-core`) | Complete | ✅ reference |
| **Kotlin implementation** (`android/core-crypto`) | Complete | ✅ 78 vector checks |
| **C# implementation** (`desktop/Obscura.Core`) | Complete | ✅ 98 vector checks, passed first run |
| **Recovery phrase** — 24 words, BIP-39 English, checksummed | Complete | ✅ vs `@scure/bip39` over 200 random cases, in all three |
| **Sealed key backup** — export-grade Argon2id, or phrase-sealed | Complete | ✅ round-trips across all three |
| **Key wrapping** — Argon2id password, recovery, WebAuthn PRF, Android Keystore | Complete | ✅ |
| **Storage backends** — memory, filesystem, **Google Drive** (TS *and* Kotlin) | Complete | ✅ conformance × 3; Kotlin Drive vs a real HTTP fake |
| **In-place re-encryption** of existing Drive files (verify-before-destroy) | Complete | ✅ 9 tests incl. failure injection |
| **Takeout importer** — streaming ZIP64, sidecar matching, content-hash dedupe, resumable | Complete | ✅ 41 tests |
| **Google Photos Picker import** | Complete | ✅ 15 tests vs a fake Picker API |
| **Vault export** — decrypted ZIP (ZIP64), read back by .NET's own extractor | Complete | ✅ 21 tests |
| **Trash · fsck · vault lifecycle** | Complete | ✅ 24 tests |
| **Server** — SQLite, session rotation with reuse detection, rate limiting, audit log | Complete | ✅ 56 tests |
| **Android `:app`** — Material 3, auto-lock, camera-roll sync, Keystore, Media3 | Complete | ✅ **runs on an emulator**, driven end to end |
| **Google-free Android build** (`foss`) | Complete | ✅ asserted by scanning the APK's dex |
| **Desktop app** (Avalonia) | Complete | ✅ builds, runs, opens vaults written by the other two |
| **WebAuthn / passkeys** | Complete | ⚠️ typechecks; no browser E2E |

### Interoperability

Vectors prove each implementation reproduces the reference's output. They cannot prove the reverse —
that something *this* implementation wrote is readable elsewhere — because the fixtures all came
from the reference. So a second check runs the other way, on one real folder on a real disk:

```
C#          creates the vault; writes notes.txt, a 5,000-byte binary, and 写真.heic
            and a sealed key backup
TypeScript  opens it, reads all three byte-for-byte, opens the sealed backup,
            writes from-typescript.txt
Kotlin      opens it, reads what both wrote, opens and re-seals the backup,
            writes from-kotlin.txt
C#          reads everything back
```

```bash
desktop/Obscura.Vectors/bin/Debug/net9.0/Obscura.Vectors.exe --emit-interop /tmp/vault
```

Three implementations, one vault, no fixture in between — including a non-ASCII filename surviving
the whole loop.

---

## Quick start

```bash
npm install && npm run verify
```

```bash
npm run dev -w @obscura/web          # console at http://localhost:5173
```

The Android app. `foss` has **no Google libraries compiled into it at all** — the one to install on
GrapheneOS or any de-Googled Android; `play` adds Drive sign-in:

```bash
cd android && ./gradlew :app:assembleFossDebug
```

The desktop app — same format, same design:

```bash
dotnet run --project desktop/Obscura.Desktop -- --vault /path/to/vault
```

Self-host the API and console in one container:

```bash
cp .env.example .env && docker compose up -d
```

Everything, including the cross-implementation checks and both APKs:

```powershell
pwsh tools/verify.ps1
```

---

## How it protects data

- **Two 256-bit master keys per vault**, generated on-device, never transmitted. Wrapped once per
  unlock method — password, passkey, device biometric, recovery phrase — any one opens the vault.
- **Content** in 256 KiB AES-256-GCM chunks, each bound to its file header, its index, *and the
  total chunk count*, so tampering, reordering, truncation and cross-file transplants all fail
  authentication rather than yielding wrong plaintext.
- **Filenames** use AES-256-GCM-SIV keyed per directory, so the same name in two folders encrypts
  differently and cannot be correlated.
- **The directory tree is flattened** into HMAC-derived buckets — keyed, so two vaults do not share
  a root path and the folder layout is invisible to the storage provider.
- **The server is zero-knowledge.** Accounts, MFA secrets, and opaque wrapped blobs. Compromising it
  yields no plaintext and no keys.

It does **not** hide file sizes (to within 16 bytes per chunk), object counts, or access timing. And
if you lose both your password and your recovery phrase, the data is unrecoverable — by you, by us,
by anyone. That is inherent to the design, not a gap in it.

---

## Documentation

| Document | What it covers |
|---|---|
| **[RESEARCH.md](docs/RESEARCH.md)** | Why Photos cannot store ciphertext; what "without purging" can and cannot mean |
| **[CRYPTO-SPEC.md](docs/CRYPTO-SPEC.md)** | Normative OBSCURA-1 format: keys, wrapping, chunks, filenames, threat model |
| **[AUTH.md](docs/AUTH.md)** | Password / passkey / MFA design, and why TOTP guards the account rather than the files |
| **[ARCHITECTURE.md](docs/ARCHITECTURE.md)** | System shape, buckets, sources vs targets, sync, server threat model |
| **[ROADMAP.md](docs/ROADMAP.md)** | What to build next, in order |
| **[ENGINEERING-NOTES.md](docs/ENGINEERING-NOTES.md)** | Invariants that are not obvious from the code, and the mistakes already made once |

---

## Layout

```
docs/                RESEARCH · CRYPTO-SPEC · AUTH · ARCHITECTURE · ROADMAP ·
                     ENGINEERING-NOTES · screenshots
packages/crypto-core TypeScript OBSCURA-1 reference implementation + vector generator
apps/server          zero-knowledge account/MFA/key-wrap API (Node, no runtime deps)
apps/web             console (Vite + React, crypto in a Web Worker)
android/             :core-crypto (pure JVM, vector-tested) and :app (foss + play flavours)
desktop/             Obscura.Core (third implementation) · Obscura.Desktop (Avalonia)
                     Obscura.Vectors (vector runner — a console app, not a test project,
                     because Smart App Control blocks `dotnet test` on the dev machine)
tools/verify.ps1     one command that checks all of the above
```

## Before this is real software

1. **Get the format independently reviewed.** Freeze it first.
2. **Point the Drive backend at real Google** and expect contract surprises the fake does not model.
3. **Run the Android app on a phone** — Keystore, StrongBox, biometric invalidation.
4. **Put the server behind TLS** and give it backups and a scaling story.
5. **Treat recovery UX as the highest-risk surface.** Zero-knowledge means a lost phrase is
   unrecoverable data loss; that flow deserves more care than the crypto did.

---

## Licence

[GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only).

The Affero clause is the point rather than an afterthought. This is a tool whose entire claim is
that you can check what it does with your files, and the ordinary GPL lets someone run a modified
copy as a hosted service without ever publishing their changes — which is exactly the position a
user of an encrypted vault cannot verify their way out of. **Under §13, running a modified version
as a network service obliges you to offer its source to the people using it.** Self-hosting it
unchanged carries no such duty; modifying it and serving other people does.

For the avoidance of doubt about what the licence does *not* promise: §§15–16 disclaim all warranty.
Nothing here has had an independent security review, and the status block at the top of this file
means what it says.
