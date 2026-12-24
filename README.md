# Obscura

An encrypted vault for your files, with an app for Android, an app for the desktop and a console for the browser. All three open the same
vault. Files are encrypted on your device, and whoever stores the vault sees only scrambled blocks under scrambled names.

A vault is an ordinary folder. Keep it on a USB stick, on a NAS, or in the folder that Syncthing, OneDrive, Dropbox or Google Drive
already carries between your machines.

![The files of a vault in the browser console](docs/screenshots/web-files.webp)

> **Status: 0.6, a test version. Nobody independent has reviewed it.** The apps work and are tested from end to end, including one vault
> that passes through all three. They have not been used with a real Google account or on a real phone yet. Do not keep the only copy of
> anything in here. **If you need a vault today, use [Cryptomator](https://cryptomator.org).** It is audited and mature.

---

## What it does

| | Browser | Desktop | Android |
|---|---|---|---|
| Vault in a folder | Chrome and Edge | yes | yes |
| Vault inside the app | yes | | yes |
| Vault in Google Drive | needs a [client id](#google-drive) | through its sync folder | `play` build, needs a client id |
| Add, search, rename, delete with undo | yes | yes | yes |
| All photos by month | yes | yes | yes |
| All documents in one list | yes | yes | |
| Look at photos | yes | yes | photos and videos |
| Hide photos from people who can see the screen | yes | yes | yes |
| Back up the camera roll | | | yes |
| Import a Google Takeout archive | yes | | |
| Unlock with a passkey | yes | | |
| Replace a forgotten password with the phrase | yes | yes | yes |
| Key backup | save and restore | save and restore | save and restore |
| Check for damage and repair | yes | | |
| Export everything as a zip | yes | yes | yes |

---

## The browser console

You say where the vault should be, choose a password, and get to the files. Nothing is installed, and no account is needed.

| Where it lives | Vaults on this computer |
|---|---|
| ![Choosing a home for a new vault](docs/screenshots/web-start.webp) | ![Two vaults, one selected](docs/screenshots/web-vaults.webp) |

Everything secret happens in a Web Worker. Files are read, encrypted and stored piece by piece, so a file of several gigabytes takes about
as much memory as a small one. Several tabs can work in one vault without undoing each other's changes.

The first page shows the latest photos of the whole vault. All of them, by month, have a page of their own, and so do the documents. The
small pictures are made on your computer after unlocking, stay in memory, and are gone when the vault is locked.

| Photos | One of them |
|---|---|
| ![All photos by month](docs/screenshots/web-photos.webp) | ![A photo from the vault, decrypted in the browser](docs/screenshots/web-preview.webp) |

Tick several files to save, move or delete them together. "Hide photos" takes pictures and their names off the screen when somebody sits next
to you.

| Several at once | Documents |
|---|---|
| ![Several files selected](docs/screenshots/web-select.webp) | ![All documents of the vault](docs/screenshots/web-documents.webp) |

Deleted files go to the trash and stay there until you empty it. The check looks for damaged files, and the export writes everything into
one ordinary zip.

| Trash | Check and export |
|---|---|
| ![The trash](docs/screenshots/web-trash.webp) | ![Checking and exporting](docs/screenshots/web-check.webp) |

In a narrow window the menu moves to the top.

<img src="docs/screenshots/web-narrow.webp" width="300" alt="The console in a narrow window">

### The recovery phrase

24 words that open the vault when the password is gone. They are shown once, and you type three of them back, because a box that says "I
saved it" proves nothing. A misspelled word is not on the list, and two swapped ones fail the checksum, so a bad copy is noticed on the day
you make it.

| Shown once | Then checked |
|---|---|
| ![24 words](docs/screenshots/web-phrase.webp) | ![Typing three of them back](docs/screenshots/web-quiz.webp) |

If the tab closes before that, the vault reminds you until there is a phrase that somebody has confirmed.

### Security

The password, the phrase, passkeys, the key backup and the automatic lock are on one page.

![The security page](docs/screenshots/web-security.webp)

### Reactive UI

A switch for more motion: panels slide in, buttons ripple, and a bar follows a new password as you type. It is off by default and changes
nothing but the looks. The bar counts length and variety. It has no dictionary, so take it as feedback and not as a promise.

![The reactive mode with its password bar](docs/screenshots/web-reactive.webp)

---

## Android

For Android 8 and newer. The vault lives in the app, or in a folder that you pick, which can be one that Syncthing or Nextcloud carries to
your other machines.

| Files | Photos | Backup | Unlock |
|---|---|---|---|
| ![Files on the phone](docs/screenshots/android-files.webp) | ![Photos by month](docs/screenshots/android-photos.webp) | ![The camera roll backup](docs/screenshots/android-backup.webp) | ![Unlocking](docs/screenshots/android-unlock.webp) |

**The camera roll backup** encrypts photos and videos on the phone, in the original quality and with the places in them, and puts them into
folders by year and month. It runs while the vault is unlocked. When the phone locks, the vault does too: the app then says how many photos
wait, and stores them after the next unlock. A photo that is already in the vault is not stored twice.

**The build without Google cannot use the internet.** It does not have the permission, and Android enforces that. The `play` build adds Google
Drive. It has been tested against a stand-in for Google, and not with a real account yet.

| Home of the vault | Recovery phrase | Trash | Settings |
|---|---|---|---|
| ![Choosing where the vault lives](docs/screenshots/android-start.webp) | ![24 words](docs/screenshots/android-phrase.webp) | ![The trash](docs/screenshots/android-trash.webp) | ![Settings](docs/screenshots/android-settings.webp) |

The app cannot be captured in a screenshot, and it is blank in the list of recent apps. These pictures come from a build where that was switched off.
There is no unlocking by fingerprint yet.

---

## Desktop

For Windows, Linux and macOS. It opens any vault folder, also one that the browser or the phone made. It is tested on Windows and Linux.
Nobody has tried it on a Mac yet.

![The files of a vault in the desktop app](docs/screenshots/desktop-files.webp)

It locks itself after a while without use, and on Windows also when the screen is locked or the computer goes to sleep. HEIC and AVIF
pictures cannot be shown here. They can be saved and opened in another program.

| Photos by month | One of them |
|---|---|
| ![All photos by month](docs/screenshots/desktop-photos.webp) | ![One photo](docs/screenshots/desktop-picture.webp) |

| Unlock | Recovery phrase |
|---|---|
| ![Unlocking](docs/screenshots/desktop-unlock.webp) | ![The phrase](docs/screenshots/desktop-phrase.webp) |

| Delete, with undo | Settings |
|---|---|
| ![A file moved to the trash](docs/screenshots/desktop-undo.webp) | ![Settings](docs/screenshots/desktop-settings.webp) |

---

## Start

### Download

The [releases](https://github.com/dboudreau00/Obscura/releases) have the Android app and the desktop app for Windows, Linux and macOS, with a
list of checksums.

- **Windows and macOS warn about the desktop app.** It is not signed with a certificate from Microsoft or Apple. Compare the checksum, or build it
  yourself.
- **On Linux** the desktop app needs the package `libicu`.
- **The Android app** is signed with a key of this project. The SHA-256 fingerprint of its certificate is
  `1030ee6b 047ef2ae 505b13b9 def4996b 991f8723 8ea85ffa 2b389283 ba2236dc`, and `apksigner verify --print-certs` shows it.

### Console and server

In one container:

```bash
cp .env.example .env
docker compose up -d
```

Then open `http://localhost:8787`. The server hands out the console. An account on it is optional, and does one thing: it keeps a copy of a
vault's locked keys, for the day the vault file is lost. Before other people can reach the server, put it behind TLS and read the comments
in `.env.example`.

### Build it yourself

| | Needs | |
|---|---|---|
| Desktop | .NET 10 SDK | `dotnet run --project desktop/Obscura.Desktop` |
| Android | JDK 21, Android SDK with `platforms;android-37.1` | `cd android && ./gradlew :app:assembleFossDebug` |
| Console and server | Node 24 or newer | `npm ci`, then `npm run verify`, then `npm run dev -w @obscura/web` |

The Android build comes in two variants. `foss` has no Google code in it, which the gate checks by looking inside the finished APK. `play` adds
Google Drive.

### Google Drive

Drive needs an OAuth client id of your own. In the Google Cloud console, create one of the type "Web application" with the redirect address
`https://your-server/oauth.html`, and set it as `OBSCURA_GOOGLE_CLIENT_ID`. Without it, the console does not mention Drive. For the `play` build
of the Android app, add one of the type "Android" to the same project, with the package `dev.obscura.app` and the SHA-1 of the key you sign
with. Obscura only asks for `drive.file`, which covers the files it made itself.

---

## How it protects data

- **A random master key for each vault**, made on your device and never sent anywhere. It is stored locked, once for each way in: the
  password through Argon2id, the phrase, and each passkey.
- **Content** is encrypted with AES-256-GCM in blocks of 256 KiB. Each block is tied to its file, its position and the number of blocks, so
  changing, swapping, cutting off or mixing them is noticed.
- **Names** are encrypted with AES-256-GCM-SIV, with a key that depends on the folder. The same name in two folders looks different.
- **The folder tree** is flattened. Whoever stores the vault sees groups of objects, and neither what the folders are called nor how they nest.
- **A key backup** can be locked with its own password, at up to 512 MiB of memory for each guess, or with the phrase, where there is nothing to guess.

What it does not do:

- **Hide sizes, counts and times.** Sizes show to the byte.
- **Stop somebody from guessing at a stolen copy.** No limit on attempts reaches a file that somebody else has. A long password does.
- **Notice an old copy.** Whoever stores the vault can put back an earlier state of it.
- **Take back a password.** Changing it does not lock a copy that somebody made before.
- **Help when both the password and the phrase are lost.** Then the files are gone, and nobody can bring them back.

The full list, and what a stolen server or a hostile one can do, is in the [threat model](docs/ARCHITECTURE.md#threat-model).

---

## Why Google Photos is not a home for a vault

Photos accepts photos and videos and nothing else, and offers apps no way to replace or delete one. Encrypted files do not fit in there. So
it is a source: export the library with Google Takeout and import the archive. Deleting from Photos also takes time, 60 days in the trash and
then months in Google's backups. A photo that is encrypted before it leaves the phone has no such tail, and that is what the camera roll backup is
for. The research is in [RESEARCH.md](docs/RESEARCH.md).

---

## What is tested

```powershell
pwsh tools/verify.ps1
```

runs everything below but that last journey, and so does CI on every push.

| | |
|---|---|
| Format and vault in TypeScript | 394 tests |
| Server | 123 tests, among them an upgrade from a 0.5 database |
| Console | 185 tests in a real Chrome, against the real server |
| Kotlin core | 192 tests |
| C# core | 423 checks |
| Desktop app | 21 journeys through the real window, without a display |
| Android app | both variants built and checked with lint. Its journey needs a device: `pwsh tools/verify.ps1 -Phone` |
| Shared vectors | fixed inputs and outputs, and a whole vault that all three must read alike |

Vectors show that each implementation agrees with the first one. They cannot show that what one writes is readable by the others, so one live
vault also makes the rounds: C# creates it, TypeScript and Kotlin read it, write into it, delete, restore and change the password, and C# reads
everything back. A conflict copy of the kind sync tools leave behind is dropped in on the way.

What no test here covers is in the [roadmap](docs/ROADMAP.md#not-proven-yet).

---

## Documents

| | |
|---|---|
| [CRYPTO-SPEC.md](docs/CRYPTO-SPEC.md) | The format: keys, blocks, names, folders, trash |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | How the parts fit together, and the threat model |
| [AUTH.md](docs/AUTH.md) | Unlocking a vault, signing in to a server, and why these are two things |
| [ENGINEERING-NOTES.md](docs/ENGINEERING-NOTES.md) | Rules for changing the code, and mistakes already made once |
| [RESEARCH.md](docs/RESEARCH.md) | What Google Drive and Google Photos allow |
| [ROADMAP.md](docs/ROADMAP.md) | What is missing |

```
packages/crypto-core   the format in TypeScript, and the generator of the shared vectors
apps/web               the console: React, with all cryptography in a worker
apps/server            serves the console, optional accounts: Node and SQLite
android/               core-crypto, the format in Kotlin, and the app
desktop/               Obscura.Core, the format in C#, the app, its journeys and the vector runner
tools/                 the checks that cover all of it
```

---

## Licence

[GNU Affero General Public License v3.0](LICENSE) only. If you change Obscura and let other people use it over a network, you have to offer them
your changes. For something that asks to be trusted with files, that is the point. There is no warranty.
