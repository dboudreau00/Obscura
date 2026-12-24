# Obscura: architecture

## 1. Shape of the system

```
┌──────────────────┐  ┌──────────────────┐  ┌──────────────────┐
│  Web console     │  │  Desktop app     │  │  Android app     │
│  React + worker  │  │  .NET + Avalonia │  │  Kotlin, Compose │
│  crypto-core     │  │  Obscura.Core    │  │  core-crypto     │
└────────┬─────────┘  └────────┬─────────┘  └────────┬─────────┘
         │                     │                     │
         └──────────── ciphertext only ──────────────┘
                               │
              ┌────────────────┴─────────────────┐
              ▼                                  ▼
   ┌─────────────────────────┐       ┌──────────────────────┐
   │ A folder                │       │ Google Drive         │
   │ on disk, or carried by  │       │ optional, drive.file │
   │ any sync tool           │       │ web and `play` build │
   └─────────────────────────┘       └──────────────────────┘

   ┌──────────────────────────────────────────────────────────┐
   │ Obscura server: serves the console. An account is        │
   │ optional and keeps a copy of a vault's wrapped keys.     │
   │ It never receives a file, a file name or a vault key.    │
   └──────────────────────────────────────────────────────────┘
```

Two properties define the system, and the rest follows from them:

1. **Plaintext never leaves the client.** Encryption happens in the app or in the browser tab. The
   server and the storage provider only ever hold ciphertext.
2. **Storage is dumb.** It needs `put`, `get` with byte ranges, `list`, `delete` and `stat`. Anything
   that can do that can hold a vault, which keeps Obscura from being hostage to one vendor.

**An ordinary folder is the shared home of a vault.** All three clients can open the same one. Moving it
between machines is left to whatever already does that: a USB stick, Syncthing, a NAS, or the folder of
a cloud client. Obscura has no sync engine of its own.

---

## 2. Buckets

A **bucket** is a named vault with its own keys in one place. Buckets do not share a master key, so the
password of one opens nothing in another.

The list of buckets stays on the device that made it. The server never learns a bucket's name, size or
location.

Nothing is preallocated. A vault takes the size of its contents plus 92 bytes per file and 16 bytes per
256 KiB chunk.

---

## 3. Where files come from and where vaults live

**Sources**, read as plaintext and encrypted on the device:

| Source | Web | Desktop | Android |
|---|---|---|---|
| Files and folders you pick or drop | yes | yes | files |
| Camera roll (`MediaStore`) | | | yes |
| Google Takeout archive | yes | | |

**Homes**, which hold ciphertext:

| Home | Web | Desktop | Android |
|---|---|---|---|
| A folder | Chrome and Edge (File System Access API) | yes | yes (system folder picker) |
| Storage private to the app | this browser (OPFS) | | on the phone |
| Google Drive | if the server has a client id | | `play` build |
| Memory, to try it out | yes | | |

**Google Photos is never a home.** Photos rejects files that are not media, and ciphertext dressed up as
media is a policy violation and no place for somebody's only copy. `RESEARCH.md` section 2 has the detail.

---

## 4. Finding a file

A directory is an encrypted pointer to an id, and the contents of a directory sit under a hash of that id
(`CRYPTO-SPEC.md` section 5). Resolving a path costs one small read per level. Clients keep these pointers
in memory while a vault is open. There is no index on disk, so there is nothing to get out of step with
the vault and nothing else that needs encrypting.

**What needs the whole vault** is made from one walk through it, in memory: the search, the latest photos, the
pages with all photos and all documents, and the number of files in a folder. The walk starts after the files
are on the screen. After a change the client looks again, and once a minute at most it looks for what other
devices have done. A damaged folder is left out of these pages. The check is there to say what is wrong with it.

The month of a photo comes from the folders for year and month that an import and the camera backup make, or
else from the time at which the storage received the file. A vault keeps no other time.

**Small pictures** are made on the device from the decrypted file. They are kept in memory only, 64 MB at most,
and are gone when the vault is locked, together with those still being made. The size of a picture is read from the
first bytes of its file before anything is decoded: a file of a few kilobytes can claim to be 60,000 pixels wide
and high. Above 100 megapixels or 40 MB there is no small picture. Videos get a sign and no frame.

**"Hide photos"** is for whoever else can see the screen. It takes away pictures and names, and nothing is decrypted
for them. It protects nothing else, and it is remembered on the device, for all vaults.

---

## 5. Writing without losing anything

- **A new object appears only when it is complete.** Folder backends write to a temporary name, flush, then
  rename. Drive uploads are resumable and are checked against the expected size.
- **A name that is taken is not overwritten.** The writer is refused, or keeps both files, or replaces
  because the person said so (`CRYPTO-SPEC.md` section 7.4).
- **Locking stops writes.** Keys are wiped behind a flag, and each write checks again just before it stores,
  so nothing is ever kept under a wiped key (section 2).
- **Key changes start from the manifest as stored**, not from a copy read at unlock (section 4.1).
- **Deleting moves to the trash.** Nothing in the trash expires by itself (section 7.6).
- **A conflict copy left by a sync tool** is skipped and counted. It does not close the folder (section 7.5).

What this does not cover: two machines that change the same file at the same time, through a sync tool, get
that tool's conflict handling. The second copy shows up as an entry that cannot be read. Nothing in the
format detects a provider that serves an old version of the whole vault (`CRYPTO-SPEC.md` section 8).

---

## 6. Server

Small on purpose, and nobody needs an account on it to use a vault. It serves the console, and it can keep
a copy of a vault's wrapped keys so that a lost or damaged vault file can be rebuilt.

```
GET    /v1/config                          what the console may offer: registration, Google client id
GET    /v1/health, /v1/ready, /v1/metrics  operations

POST   /v1/auth/register, login, logout, refresh, password
GET    /v1/auth/sessions                   and DELETE, one or all others
*      /v1/auth/webauthn/...               passkeys: enrol, sign in, list, remove
POST   /v1/auth/totp/...                   enrol, confirm, verify, disable, new backup codes

GET    /v1/vaults                          vaults with a key copy here
*      /v1/vaults/:id/keywraps[/:wrapId]   read, replace or remove the copy

GET    /v1/account, /export, /audit        what is held here, and what happened
DELETE /v1/account
```

`node:http`, SQLite through `node:sqlite`, and one runtime dependency (`@simplewebauthn/server`). The schema
carries a version, and an update migrates an existing database.

### <a id="threat-model"></a>Threat model

**A stolen server database yields** email addresses, password hashes (scrypt), passkey public keys and labels,
vault ids, session times and coarse network addresses, and wrapped keys. It yields no file, no file name and no
key that opens a vault. A wrapped key can only be attacked by guessing the vault password against Argon2id.
The two-factor secrets are in it as well, readable unless `OBSCURA_SECRET_KEY` is set.

**Somebody who controls the running server** can do more than that. The server also delivers the console's
code, so they can deliver code that takes the password at the next visit. No design that loads its code from a
server avoids this. The remedies are to run the server yourself, or to use the desktop or Android app, which do
not load code from anywhere.

**A compromised cloud account yields** ciphertext with opaque names, plus sizes, counts, timestamps and the shape
of the tree as numbers of objects. It can also delete or roll back the vault. Keep a second copy.

**A compromised device with an open vault yields** everything in that vault. Auto-lock, `FLAG_SECURE` and
wiping keys at lock make the window shorter. They do not close it.

---

## 7. Android app

| Concern | Choice |
|---|---|
| UI | Jetpack Compose, Material 3 |
| Background work | WorkManager with a `dataSync` foreground service |
| Media in | `MediaStore`, with the original files including their location data |
| Video playback | Media3 with a data source that decrypts the range it is asked for |
| Crypto | `core-crypto`: BouncyCastle for AES-GCM-SIV and Argon2id, the platform for AES-GCM |

```
android/
  app/           UI, MediaStore, WorkManager, folder access
  core-crypto/   OBSCURA-1, vault, trash, export, Drive client. Plain JVM, no Android imports
```

`core-crypto` has no Android imports so that all of it runs in ordinary JVM tests, without an emulator.

Two flavours: `foss` has no Google code in it, and the gate looks inside the built APK to be sure. `play` adds
Google Drive.

**The vault stays locked while the phone is locked.** New photos are counted and announced, and stored at the
next unlock. Storing them earlier would take a key that opens the vault without its owner.

---

## 8. Web console

Vite, React and TypeScript, as a single page. Server rendering is ruled out: a server that renders pages is a
server that sees plaintext.

Everything that touches a key runs in a **Web Worker**. The page sends requests and receives results, and each
request names the vault it belongs to. Tabs share a lock per vault, so two of them cannot undo each other's work.
Files are read, encrypted and stored piece by piece, whatever their size.

The page runs under a content security policy without inline script and without third-party origins, except
Google's API when Drive is switched on.

**Signing in to Google** happens in a window of Google's own, which comes back to `oauth.html` with a token for one hour and for
`drive.file`. The page passes the token on, and it stays in memory. Google documents this flow for pages without a server and advises
against it, because a token in an address can leak. The flow it recommends puts Google's script into the page where people type the
password of their vault, and needs a server that holds a secret and sees the tokens. Neither fits here.

---

## 9. Desktop app

.NET and Avalonia, one self-contained program. `Obscura.Core` holds the format and the vault, and has no user
interface in it. `Obscura.Vectors` checks it against the shared vectors, and `Obscura.UiTests` drives the real
window without a display.

---

## 10. Repository layout

```
packages/crypto-core/   OBSCURA-1 in TypeScript, the shared vectors and their generator
apps/server/            the server
apps/web/               the console, and its browser test
android/                app and core-crypto
desktop/                Obscura.Core, Obscura.Desktop, Obscura.Vectors, Obscura.UiTests
tools/                  verify.ps1 runs every check, interop.mjs passes one vault between all three
docs/                   this folder
```

What has been checked, and what has not, is in the README.
