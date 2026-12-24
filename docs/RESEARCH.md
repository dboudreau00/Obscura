# Obscura: feasibility research

> What was found out before and during the build, kept because the reasons still hold. Two of the paths
> described here were built and taken out again in 0.6: importing through the Photos Picker API (its download
> addresses cannot be read from a web page) and encrypting files in place in Drive (section 3.5). Google Takeout is
> the way to bring a Photos library into a vault.

**Date of research:** 2026-08-11
**Question asked:** Can we build a Cryptomator-style encrypted vault that encrypts anything uploaded to
Google Drive *and* Google Photos, without having to purge Google Photos?

**Short answer:**

| Goal | Verdict |
|---|---|
| Cryptomator-style client-side E2EE vault, Android + web | ✅ **Yes**: well-trodden ground |
| Encrypted buckets that grow dynamically, multiple independent vaults | ✅ **Yes** |
| Store the encrypted blobs in **Google Drive** | ✅ **Yes**: Drive is a general-purpose blob store |
| Auto-backup the Android camera roll into an encrypted vault | ✅ **Yes** |
| Store encrypted blobs **inside Google Photos** | ❌ **No**: see §2. This is the one hard blocker |
| Bulk-read the user's existing Google Photos library via API to convert it | ❌ **No**: API access was removed in March 2025 (§2.2) |
| Import existing Google Photos into the vault *without deleting them* | ⚠️ **Yes, with caveats**: via Picker API or Takeout (§3) |
| Retroactively encrypt photos *in place* at Google | ❌ **No**: physically impossible without deleting + re-uploading |
| **Overwrite existing Google Drive files in place with ciphertext** | ✅ **Yes**: `files.update` preserves the fileId; see §3.5 |
| **Purge the plaintext left behind in Drive revision history** | ✅ **Yes, for binary files**: `revisions.delete`; not for Workspace docs |
| **Overwrite or delete a Google Photos media item via API** | ❌ **No**: no content-replace and no delete endpoint exists at all |
| Promptly remove Google's plaintext copy after deleting | ⚠️ **No**: 60-day trash + up to ~6 months in backups; see §3.6 |

The design consequence: **Google Photos becomes an import *source*, never a storage *target*.**
Google Drive is the storage target. That single reframing makes the whole product buildable.

---

## 1. What definitely works

### 1.1 The vault model

Cryptomator's architecture is the right reference and it is fully replicable:

- A random 256-bit master key pair (`encKey`, `macKey`) generated on-device, never transmitted.
- The master key is wrapped (encrypted) once per unlock method: password, passkey, device
  biometric, recovery code. Any single wrap unlocks the vault.
- File **contents** are encrypted in independent chunks, so files stream, seek, and resume without
  ever materialising plaintext.
- File and folder **names** are encrypted deterministically, and the directory tree is flattened into
  hashed buckets so the cloud provider cannot infer structure or path depth.
- The cloud provider stores nothing but opaque blobs with opaque names.

Everything above is implemented in `packages/crypto-core` and specified normatively in
[CRYPTO-SPEC.md](./CRYPTO-SPEC.md).

### 1.2 Google Drive as the backend

Drive does not inspect, transcode, or reformat file contents. An encrypted blob uploaded to Drive
comes back byte-identical. Resumable uploads handle large media over flaky mobile links, and the
Drive API supports byte-range downloads, which pairs exactly with chunked content encryption to give
seekable video playback from inside the vault.

**Important scope decision:** use `https://www.googleapis.com/auth/drive.file` only.

- `drive.file` is a **non-restricted** scope covering two things: files the app created, **and files
  the user explicitly hands it through the Google Picker, including files that already existed.**
  That second half is easy to miss and is what makes in-place migration possible (§3.5).
- `drive` / `drive.readonly` are *restricted* scopes: shipping them on Play requires an annual
  third-party CASA security assessment, which is expensive and slow for an independent developer.

So `drive.file` is sufficient for everything Obscura needs, including reaching into a user's existing
library. The price is that access is per-file and user-driven rather than blanket, which is the
right shape for this product anyway. **Design for it and never ask for more.** (Re-verify Google's
current scope classification before you submit to Play: this policy area moves.)

### 1.3 Android camera-roll backup

Standard, supported territory:

- Enumerate new media via `MediaStore` + a `ContentObserver`, or a periodic `WorkManager` scan.
- Permissions: `READ_MEDIA_IMAGES` / `READ_MEDIA_VIDEO` on Android 13+, with Android 14+'s partial
  grant (`READ_MEDIA_VISUAL_USER_SELECTED`) handled gracefully.
- Upload under a `dataSync` foreground service with `WorkManager` constraints (unmetered, charging,
  battery-not-low) so backups do not eat the user's data plan.

---

## 2. The blocker: Google Photos

Two independent problems. Either one alone would be disqualifying.

### 2.1 Google Photos will not store ciphertext (write path)

Google Photos is a *media* service, not a blob store. The upload endpoint accepts image and video
formats and validates them. An AES-GCM ciphertext is high-entropy binary. It is not a decodable
JPEG, HEIC, or MP4, so the upload is rejected outright.

The only way around that is steganography: wrap the ciphertext inside a container Google accepts as
media. Do not do this:

- **It is a policy violation.** The Photos API User Data and Developer Policy restricts uploads to
  genuine media items. This is a Play-review and API-revocation risk for the whole app.
- **It is not durable.** Google reserves the right to process, re-encode, and strip metadata from
  stored media. Even where API uploads are documented as retaining original quality, "we currently do
  not re-encode" is not a storage guarantee you can build a vault on. A future pipeline change
  silently destroys every file the user owns.
- **It is grossly inefficient.** Survivable image-domain steganography costs roughly an order of
  magnitude in size, on a quota the user is already paying for.

A vault whose durability depends on a third party's undocumented non-transformation of data is not a
vault. **Photos is out as a storage target, permanently, not pending a workaround.**

### 2.2 Google Photos will not let you read the library (read path)

This changed under everyone's feet on **31 March 2025**. The Library API no longer grants access to a
user's library at all:

- The `photoslibrary.readonly`, `photoslibrary.sharing`, and broad `photoslibrary` scopes were
  **removed**. Calls relying on them return `403 PERMISSION_DENIED`.
- What remains (`list`, `search`, `get`) is scoped to **media items your own app created**
  (`photoslibrary.readonly.appcreateddata`).
- `photoslibrary.appendonly` still permits uploading and album creation.

So the "scan the user's 40,000 photos and convert them" flow that would have been possible in 2024
cannot be built today. There is no API that enumerates someone's existing Google Photos library.

Google's designated replacement is the **Google Photos Picker API** (introduced September 2024): the
user is shown a Google-hosted picker, selects specific items, and the app receives access to only
those. It is a genuine, supported path, but it is *user-driven selection*, not bulk enumeration.

---

## 3. What "without purging Google Photos" can actually mean

The request is reasonable and mostly satisfiable, but one interpretation is physically impossible, so
be precise about which one you want.

| Interpretation | Feasible? | How |
|---|---|---|
| **A.** Existing Photos content gets encrypted *in place* at Google | ❌ Impossible | Google holds plaintext. The only way to remove plaintext from Google is to delete it. No API, and no vendor, can retroactively encrypt data already sitting on their servers. |
| **B.** Keep using Google Photos as-is; new camera-roll captures also go into an encrypted vault | ✅ Yes | Android `MediaStore` watcher → encrypt → upload to a Drive-backed bucket. Photos is untouched. |
| **C.** Copy existing Photos content into the vault, leaving the originals in Photos | ✅ Yes | Picker API (user selects) or Takeout import (bulk). Vault becomes an encrypted second copy. |
| **D.** Migrate out of Photos entirely | ✅ Yes | Takeout import → verify → *then* the user deletes from Photos, as an explicit, separate, opt-in action. |

**B and C together are almost certainly what you want**, with D offered as a deliberate migration the
user drives. Obscura must never delete anything from Google Photos automatically.

Be honest in the UI about the security posture of C: *"Your originals stay in Google Photos. Google
can still see those copies. Obscura holds an encrypted copy Google cannot read. To remove Google's
plaintext copy you must delete it from Photos yourself: here's a button that opens Photos to do it."*
Anything vaguer than that misleads the user about their own threat model.

### 3.1 The two import paths

**Google Photos Picker API**: good for ongoing, selective import.
User taps "Import from Google Photos", picks items in Google's own UI, Obscura downloads those bytes,
encrypts them, uploads ciphertext to the bucket. No restricted scopes, no CASA assessment, no
enumeration of the library. Scales to hundreds of items comfortably; not to tens of thousands.

**Google Takeout**: the only viable bulk path for an existing library.
The user requests a Photos export from Google, receives a set of archives, and hands them to Obscura.
The web console is the natural home for this: drop the archives in, and the browser encrypts and
uploads them **client-side**: the ciphertext is produced before anything leaves the machine, and the
Obscura server never sees plaintext. Takeout also ships per-item JSON sidecars, so original capture
timestamps, GPS, and album membership can be preserved into the vault index rather than lost.

This is slower and clunkier than an API sweep would have been. It is also the only thing that exists.

### 3.2 The Picker discards location data: the deciding difference

*(Verified 2026-08-11 against Google's Picker API documentation while implementing both paths.)*

The two import paths are **not interchangeable**, and the reason is not convenience.

Downloading a picked item requires appending a download parameter to `baseUrl`: `=d` for images,
`=dv` for video. Omitting it silently yields a resized display copy, which would quietly downgrade
every photo a user believed they had backed up. But even with `=d`, Google's documentation states
the download retains "all the Exif metadata **except the location metadata**". GPS is withheld from
the API deliberately, on privacy grounds, and there is no parameter that returns it.

So importing a library through the Picker discards every coordinate, permanently and invisibly. The
Takeout sidecars still carry `geoData`, which makes Takeout the only path that preserves a
photo library intact.

Two further Picker limits worth designing around:

- **`baseUrl` expires after 60 minutes**, sooner if the user revokes access. A long import must
  re-list rather than hold URLs, and a mid-import 403 is expiry rather than a permissions problem,
  it deserves that wording, not a generic failure.
- **Polling interval is server-dictated.** The session's `pollingConfig.pollInterval` must be
  honoured; ignoring it gets the caller throttled at the very first step, which looks to the user
  like the app is broken.

**Product consequence:** the UI must not present these as two equivalent buttons. Takeout is
"import your library"; the Picker is "add some photos". Anyone who cares where their photos were
taken must be told, before they choose, that one path throws that away.

---

## 3.5 Overwriting in place: the Drive answer is yes

*(Researched 2026-08-11 as a follow-up: "is there any way to overwrite photos on Google cloud?")*

This turns out to split cleanly, and the Drive half is genuinely good news.

### Google Drive: yes, true in-place overwrite

Three facts combine into a working migration path:

1. **`files.update` with a media upload replaces a file's content while preserving its `fileId`.**
   Links, permissions, comments, and bookmarks all survive, unlike delete-and-recreate, which
   breaks every one of them.
2. **The `drive.file` scope covers files the user selects through the Google Picker, including
   files that already existed and were not created by the app.** This is the part that makes the
   whole thing viable: no restricted scope, no CASA assessment, and yet reach into the user's
   existing library, on their explicit, per-file selection.
3. **`revisions.delete` works on binary blob files**: images, videos, PDFs. Exactly the photo case.

So: the user picks existing Drive files → Obscura downloads, encrypts, and `files.update`s the
ciphertext back over the same fileId → then purges the prior revisions holding the plaintext.
That is a real answer to "encrypt what's already up there".

### The revision trap

**Overwriting alone does not remove the plaintext.** Drive keeps prior revisions, so after a naive
`files.update` the head is ciphertext and the original is still sitting one click away in version
history. A migration that stops there has changed nothing about what Google can read.

Purgeable revisions are retained ~30 days by default (sooner if a file accumulates 100 non-
`keepForever` revisions). `keepForever` revisions persist until deleted explicitly and count against
quota. Two hard limits: the **head revision can never be deleted**, and **revisions of Google
Workspace documents (Docs/Sheets/Slides) cannot be deleted at all**, so native Workspace files
cannot be sanitised this way, only binary blobs.

And even after `revisions.delete` returns success, we cannot verify what Google retains in backups
internally. The honest claim to the user is *"removed from your Drive"*, never *"erased from
Google's servers"*.

### Ordering is the whole safety story

This operation overwrites the user's only copy of a photo. Get it wrong and the data is gone. The
implementation (`packages/crypto-core/src/inplace.ts`) is therefore built around one rule:

> **Never destroy the plaintext until the encrypted copy has been read back from the remote and
> proven to decrypt to the exact original bytes.**

The stages are: download → hash → encrypt → **verify locally** → upload → **re-download and verify
against the remote** → *only then* purge prior revisions. Purging is opt-in (`purgeRevisions`), and
a journal makes the whole run resumable and idempotent, because a migration over a large library
*will* be interrupted. If any stage fails, the plaintext revision is still there and the file is
recoverable. That property is enforced by tests, including deliberate upload-corruption and
network-failure injection.

### Google Photos: no, and it is worse than it first looks

- **There is no way to replace a media item's bytes.** `mediaItems.patch` updates the
  **`description` field only** (scope `photoslibrary.edit.appcreateddata`, app-created items only).
  No content replacement endpoint exists, and never has.
- **There is no delete method for media items at all.** The only removal operation is
  `albums.batchRemoveMediaItems`, which removes items from an album, and requires that *both the
  album and the items* were created by your app via the API. It does not delete anything from the
  library.

The second point is sharper than the general "Photos is read-restricted" finding: an app **cannot
even clean up its own uploads**. Anything Obscura ever writes to Photos is permanent as far as the
API is concerned, and only the user can remove it through the Photos app. That is a decisive reason
to never write to Photos at all, quite apart from the ciphertext problem.

**Net effect on the product:** "encrypt what's already in the cloud" is achievable for Google Drive
and impossible for Google Photos. For a user who wants their Photos library encrypted, the only
route remains export (Takeout or Picker) → encrypt into a Drive-backed bucket → delete from Photos
**by hand**.

---

## 3.6 Deletion is not immediate: the ~8-month tail

*(Researched 2026-08-11: "how long is Google Photos retention once deleted?")*

This matters more than it first appears, because the entire migration story ends with "…and then the
user deletes the originals". That step is far slower than users assume.

### Stage 1: trash

| Situation | In trash for |
|---|---|
| Backed-up photos and videos | **60 days** |
| Items never backed up (device-only) | **30 days** |
| Account storage full | Google **may purge sooner** than 60 days to reclaim space |
| Google Drive trash (for comparison) | **30 days** |

Throughout this window the item is fully intact and restorable, and still readable by Google.
Emptying the trash manually skips the wait.

### Stage 2: Google's own deletion pipeline

"Permanently deleted" in the UI is not the end. Per Google's published retention policy, once
deletion begins:

- **Active systems: around 2 months**, which explicitly includes "up to a month-long recovery
  period in case the data was removed unintentionally".
- **Backup systems: up to 6 months.**

### The number that matters

```
delete → 60 days in trash → ~2 months active systems → up to 6 months in backups
                                                       ≈ 8 months, worst case
```

Emptying the trash by hand removes the first 60 days. **The ~6-month backup tail cannot be
shortened by anyone: not the user, not us, not an API.**

### The strategic consequence

This inverts the priority between the two migration paths.

A user who moves an existing library into Obscura and deletes the originals still leaves Google
holding readable plaintext for **months** afterward. Migration reduces future exposure; it does not
undo past exposure, and nothing can.

Whereas a photo that is encrypted **before it is ever uploaded** (camera roll → vault, bypassing
Photos backup) is never plaintext on Google's servers at all. There is no tail because there was
never a copy.

So: **forward-looking encryption is categorically stronger than any migration**, and the camera-roll
watcher (ROADMAP Phase 2) deserves priority over the import paths (Phase 3) for any user whose
motivation is privacy rather than tidiness. The migration path is still worth building, but it
should be sold as "stop the bleeding", not "clean up the past".

The same clock applies to the Drive in-place overwrite in §3.5: `revisions.delete` succeeding starts
this pipeline, it does not end it.

### What the UI must therefore say

Never "your photos are now private" or "deleted from Google". The accurate phrasing is closer to:

> Deleted from your library. Google keeps deleted items in Trash for 60 days, and copies can remain
> in Google's backup systems for up to 6 months after that. Anything already uploaded stays readable
> to Google for that period. Encrypting new photos before upload is the only way to avoid it
> entirely.

Overstating this is the most likely way for the product to mislead someone about their actual
exposure, and it is the kind of claim a privacy tool gets judged on.

---

## 4. What this means for the product

The architecture that falls out of the research:

1. **Buckets are the unit of storage.** Each bucket is an independent vault: its own master key, its
   own backend binding, its own policy. "Photos", "Documents", "Drive mirror" are separate buckets
   with separate keys, so compromising one does not compromise another. Dynamic sizing is inherent:
   chunked encryption means nothing is preallocated; a bucket is exactly as large as its contents.
2. **Google Drive is the only Google storage target.** Photos and Drive have had separate storage
   pools since 2019 but share the same 15 GB free quota, so "moving photos to Drive-as-ciphertext"
   costs the user roughly the same quota it does today.
3. **Google Photos is a source connector**, sitting alongside "camera roll", "device files", and
   "Takeout archive". It never appears as a destination.
4. **The server is zero-knowledge by construction.** It holds account records, device registrations,
   WebAuthn credentials, TOTP secrets, and *opaque* wrapped key blobs. It never receives a vault password, a
   derived key, a master key, or a byte of plaintext. A stolen database must not compromise a single
   file. Somebody who controls the running server is a different case, see [ARCHITECTURE.md](./ARCHITECTURE.md#threat-model).
5. **Auth splits in two, and conflating them is the classic mistake.** Password/passkey/recovery-code
   *unlock the crypto*. TOTP MFA *guards the account and sync surface*. A time-based 6-digit code
   cannot gate local decryption, see [AUTH.md](./AUTH.md#why-totp-is-not-a-key-factor).

---

## 5. Residual risks to keep an eye on

| Risk | Impact | Mitigation |
|---|---|---|
| Google further restricts `drive.file` or reclassifies it as restricted | High: blocks the primary backend | The backend interface is pluggable, and since 0.6 an ordinary folder is the first choice and Drive an extra |
| Play review objects to a "hides files from Google" framing | Medium | Position as personal encrypted backup (Cryptomator, Proton Drive, Cryptee all ship on Play); request the minimum scope set |
| User loses password *and* recovery code | Total, unrecoverable data loss | Force recovery-code capture during vault creation, with a typed confirmation. This is inherent to zero-knowledge; say so plainly |
| Takeout import of a very large library in-browser | Medium | Stream archives with the File System Access API; chunk, checkpoint, and resume rather than buffering |
| WebAuthn PRF extension unavailable on the user's authenticator | Low | Passkey unlock is strictly optional; password unlock is always present |

---

## Sources

- [Updates to the Google Photos APIs, Google for Developers](https://developers.google.com/photos/support/updates)
- [Google Photos APIs release notes](https://developers.google.com/photos/support/release-notes)
- [Google Photos authorization scopes](https://developers.google.com/photos/overview/authorization)
- [Photos API User Data and Developer Policy](https://developers.google.com/photos/support/api-policy)
- [About the Google Photos APIs (Picker API)](https://developers.google.com/photos/overview/about)
- [Upload media, Google Photos APIs](https://developers.google.com/photos/library/guides/upload-media)
- [List and retrieve media items, Picker API](https://developers.google.com/photos/picker/guides/media-items): download parameters, `baseUrl` 60-minute lifetime, and the statement that `=d` retains all EXIF **except location**
- [Picker API sessions reference](https://developers.google.com/photos/picker/reference/rest/v1/sessions)
- [Picker API mediaItems.list reference](https://developers.google.com/photos/picker/reference/rest/v1/mediaItems/list)
- [Manage uploads, Google Drive API](https://developers.google.com/workspace/drive/api/guides/manage-uploads): resumable session URI is itself the authenticated channel; the PUT carries `Content-Length`/`Content-Range`, not a bearer token
