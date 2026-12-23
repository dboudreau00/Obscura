# Obscura Vault Format `OBSCURA-1` — Normative Specification

This document is **normative**. Three independent implementations exist (TypeScript in
`packages/crypto-core`, Kotlin in `android/core-crypto`, C# in `desktop/Obscura.Core`) and all three
MUST agree byte-for-byte on the shared test vectors in `packages/crypto-core/vectors/`.

Status: **v1 draft — unreviewed.** Not yet audited. Do not store data you cannot afford to lose
until the format is frozen and independently reviewed.

All multi-byte integers are **big-endian**. All byte strings written as `b64u` are unpadded
base64url (RFC 4648 §5). `||` denotes concatenation. `utf8(x)` is the UTF-8 encoding of `x`.

---

## 1. Primitives

| Purpose | Algorithm | Notes |
|---|---|---|
| Password KDF | Argon2id | m=64 MiB, t=3, p=1, 32-byte output (tunable, recorded per wrap) |
| Key derivation | HKDF-SHA-256 | RFC 5869 |
| Key wrapping | AES-256-GCM | 12-byte nonce, 16-byte tag |
| Content encryption | AES-256-GCM | chunked, 12-byte nonce, 16-byte tag |
| Filename encryption | AES-256-GCM-SIV | RFC 8452, nonce-misuse-resistant, deterministic |
| Directory hashing | HMAC-SHA-256 | truncated to 20 bytes, Base32 |
| CSPRNG | platform | `crypto.getRandomValues` / `SecureRandom` |

**Why GCM-SIV for names.** Filename lookup requires determinism: the same name in the same directory
must always produce the same ciphertext. Deterministic encryption with a normal AEAD would be a nonce
reuse catastrophe. GCM-SIV is explicitly nonce-misuse-resistant, so a fixed per-directory nonce is
safe. The leakage is exactly the intended minimum: an observer can tell that two identical names in
the same directory are identical, and nothing else. This is the same trade-off Cryptomator makes with
RFC 5297 AES-SIV; GCM-SIV is chosen here because it has good, audited implementations on both
platforms (`@noble/ciphers`, BouncyCastle `GCMSIVBlockCipher`).

---

## 2. Master key

A vault's root secret is 64 bytes from the CSPRNG:

```
masterKey = encKey(32) || macKey(32)
```

- `encKey` — AES-256 key. Wraps per-file content keys and encrypts file headers.
- `macKey` — HMAC-SHA-256 key. Derives directory hashes and the filename subkey.

`masterKey` is generated on-device at vault creation and **never leaves the device in plaintext**.
It exists in memory only while the vault is unlocked, and implementations MUST zero it on lock.

**Locking during an operation.** A zeroed key still encrypts. An operation that outlives the lock would
store a file under 32 zero bytes, readable by anyone and missing from the vault, and report success. So:

1. `destroy` sets a destroyed flag, visible to other threads, **before** it zeroes anything.
2. Every accessor of `encKey`, `macKey` and `filenameKey` fails with the implementation's *locked* error
   once the flag is set.
3. A write checks the flag again after its last encryption and before the object becomes visible in
   storage. If it is set, the write stores nothing and fails with the *locked* error.

A caller that receives the *locked* error MUST treat the file as not stored and keep it queued.

Two subkeys are derived from it:

```
filenameKey = HKDF-SHA256(ikm = encKey, salt = macKey, info = utf8("obscura/v1/filename"), len = 32)
```

---

## 3. Key wrapping

Each unlock method contributes one **key wrap**. Any single wrap recovers the full master key.
Adding a device, enrolling a passkey, or issuing a recovery code appends a wrap; revoking removes it.

### 3.1 Deriving the KEK

| Wrap type | KEK derivation |
|---|---|
| `password` | `Argon2id(password, salt, m, t, p) → 32 bytes` |
| `recovery` | `HKDF-SHA256(ikm = recoveryCode(32 raw bytes), salt, info = utf8("obscura/v1/recovery"), 32)` |
| `passkey` | `HKDF-SHA256(ikm = prfOutput(32), salt, info = utf8("obscura/v1/passkey"), 32)` where `prfOutput` is the WebAuthn PRF extension result |
| `device` | A non-exportable AES-256 key held in Android Keystore / StrongBox, used directly as the KEK |

`salt` is 32 random bytes per wrap, stored alongside it.

**Argon2 parameters read from a manifest or a key backup MUST be bounded before use**, to
`8 ≤ m ≤ 1048576`, `1 ≤ t ≤ 16`, `1 ≤ p ≤ 4`, integers throughout.

The ceiling is the security-relevant half. Both files are untrusted — the manifest is plaintext JSON
in a folder anyone with write access can edit, and a key backup is a file users are invited to
receive and open. Argon2's cost is linear in `m`, so an unbounded value is a denial-of-service
written by whoever can touch the file: `m = 4194304` asks for four gigabytes on every unlock attempt,
and the device is killed instead. For a vault, being locked out of your own data is the harm.

The floor rejects only what is *invalid* — zero, negative, and non-integer values, which degenerate
the KDF; 8 KiB per lane is Argon2's own minimum. It deliberately does **not** try to reject "weak"
parameters: rewriting a wrap's cost does not weaken it, it breaks it, since the KEK no longer
derives. Choosing a weak profile is a decision only the code creating a vault can make.

An implementation MUST NOT infer a new wrap's cost from an existing wrap's recorded parameters;
re-wrapping uses this build's current profile. Inheriting them would let an edited manifest set the
cost of the next password change.

### 3.2 The wrap itself

```
aad        = utf8("obscura/v1/wrap|" || vaultId || "|" || wrapId || "|" || wrapType)
nonce      = 12 random bytes
ciphertext = AES-256-GCM(key = kek, nonce, aad).encrypt(masterKey)      // 64 + 16 = 80 bytes
```

Binding `vaultId`, `wrapId`, and `wrapType` into the AAD prevents a wrap from being lifted into a
different vault or silently relabelled as a different, weaker method.

### 3.3 Serialised form

```jsonc
{
  "id": "wrp_7f3a…",
  "type": "password",
  "label": "Password",
  "kdf": { "alg": "argon2id", "m": 65536, "t": 3, "p": 1, "salt": "<b64u 32B>" },
  "nonce": "<b64u 12B>",
  "ciphertext": "<b64u 80B>",
  "createdAt": "2026-08-11T12:00:00.000Z"
}
```

For `passkey`, `kdf.alg` is `"hkdf-sha256"` and `kdf.credentialId` records which credential to
challenge. For `device`, `kdf.alg` is `"raw"` and `kdf.keyAlias` names the Keystore entry.

**Every vault MUST have at least one `password` wrap and SHOULD have exactly one `recovery` wrap.**
Passkey and device wraps are convenience layers on top; losing them must never lose the vault.

---

## 4. Vault manifest

Written to `<bucket root>/vault.obscura.json`. It contains **no secrets** — only wrapped blobs — so
it is safe for the storage provider to hold.

```jsonc
{
  "format": "OBSCURA-1",
  "version": 1,
  "vaultId": "vlt_9c2e…",
  "createdAt": "2026-08-11T12:00:00.000Z",
  "content": { "chunkSize": 262144 },
  "keyWraps": [ /* §3.3 */ ]
}
```

Rotating the master key means re-encrypting every file. Rotating a *password* means re-deriving one
KEK and rewriting one wrap — cheap, and the common case.

### 4.1 Reading and replacing the manifest

- A reader MUST refuse a `version` higher than the one it implements, and say that a newer Obscura made
  the vault. Opening it would mean writing old-format data into it.
- Creating a vault MUST fail if a manifest already exists at that location. If the check itself fails,
  that is an error, never an answer of "absent". The manifest holds the only wrapped copies of the key,
  so replacing it destroys the vault.
- A damaged manifest is reported as damaged. Only a manifest that is not there means "no vault here".
- Every change to the wraps starts from the manifest **as stored now**, not from a copy read at unlock:
  read, check `vaultId`, change, write, then use the new manifest for the rest of the session.
- Fields a reader does not know are kept when the manifest is written back.

### 4.2 Passwords that were never normalised

Desktop builds before 0.6 skipped the NFKC step of section 3.1. A desktop client therefore tries NFKC first
and the raw UTF-8 bytes second. When only the second one opens the wrap, it MUST replace that wrap with a
normalised one straight away, because no other client can open it.

---

## 5. Content encryption

### 5.1 Header (92 bytes, fixed)

```
offset  size  field
0       8     magic       = ASCII "OBSCURA1"
8       2     version     = 0x0001
10      2     flags       = 0x0000 (reserved)
12      12    hdrNonce    = random
24      68    hdrCipher   = AES-256-GCM(encKey, hdrNonce, hdrAad).encrypt(hdrPayload)
```

```
hdrPayload (52 bytes) = fileKey(32) || nonceSeed(8) || plaintextSize(8) || chunkSize(4)
hdrAad                = magic || version || flags || utf8(vaultId)
```

`fileKey` and `nonceSeed` are fresh random values per file. Because `fileKey` is unique per file,
chunk nonces cannot collide across files even though chunk indices repeat.

`hdrTag` is the final 16 bytes of `hdrCipher`.

### 5.2 Chunks

Plaintext is split into `chunkSize`-byte chunks (default 262144 = 256 KiB); the final chunk may be
short, and MAY be zero-length only when the file itself is empty.

```
chunkCount   = max(1, ceil(plaintextSize / chunkSize))
nonce(i)     = nonceSeed(8) || uint32(i)
aad(i)       = hdrTag(16) || uint32(i) || uint32(chunkCount)
chunk(i)     = AES-256-GCM(fileKey, nonce(i), aad(i)).encrypt(plaintextChunk(i))
```

The ciphertext file is `header || chunk(0) || chunk(1) || …`.

Binding `hdrTag` into every chunk's AAD ties each chunk to one specific header — chunks cannot be
transplanted between files. Binding `i` prevents reordering. Binding `chunkCount`, together with the
authenticated `plaintextSize` in the header, makes truncation and extension detectable: an attacker
who drops trailing chunks produces a file whose remaining chunks all fail authentication.

### 5.3 Size relation and random access

```
ciphertextSize(n) = 92 + n + 16 * max(1, ceil(n / chunkSize))
```

This is invertible, so a plaintext byte range maps to a ciphertext byte range without reading the
file. That is what makes seekable video playback and thumbnail extraction possible directly against a
Drive byte-range request. See `contentRange()` in `packages/crypto-core/src/content.ts`.

An empty file is 92 + 16 = 108 bytes of ciphertext: a header plus one empty authenticated chunk.

---

## 6. Filename encryption

Deterministic, scoped to the parent directory:

```
fnNonce(dirId) = HMAC-SHA256(macKey, utf8("obscura/v1/fnonce") || utf8(dirId))[0..12]
encName        = AES-256-GCM-SIV(filenameKey, fnNonce(dirId), aad = utf8(dirId)).encrypt(utf8(name))
storedName     = b64u(encName) || ".obs"
```

Including `dirId` in both the nonce and the AAD means the same filename in two different directories
produces two different ciphertexts, so an observer cannot correlate names across the tree.

Base64url is chosen over Base64 because `/` and `+` are hostile to path handling. Names whose
`storedName` would exceed the backend's limit (Drive allows 255 UTF-8 bytes) MUST be **rejected at
write time** — see §7.3.

A decrypted name MUST be re-validated against the same rules as a name being encrypted: non-empty,
not `.` or `..`, and containing no `/`, `\`, or NUL. Authentication proves a key holder wrote the
name, which in a vault shared with another person is not the same as proving this implementation
wrote it, and a name carrying a separator flows onward into export archives and extraction paths.

---

## 7. Directory layout

### 7.1 Directory IDs

Every directory has a **directory ID**: the root's is the empty string; every other is a fresh
random 128-bit value, b64u-encoded. Directory IDs are the pivot that flattens the tree — a directory's
physical location depends only on its ID, not on its path, so path depth and folder nesting are
invisible to the storage provider, and moving a subtree is a metadata-only operation.

```
dirHash(dirId) = base32(HMAC-SHA256(macKey, utf8("obscura/v1/dir") || utf8(dirId))[0..20])   // 32 chars
dirPath(dirId) = "d/" || dirHash[0..2] || "/" || dirHash[2..32]
```

The two-character fan-out keeps any single physical directory from accumulating an unreasonable
number of children.

### 7.2 Entries

Inside `dirPath(dirId)`:

- A regular file `foo.jpg` is stored as one object named `<encName>.obs` — the ciphertext of §5.
- A subdirectory `bar` is stored as an object named `<encName>.obsd` whose *content* is the ciphertext
  (§5, same format) of the subdirectory's directory ID. Resolving a path therefore costs one small
  read per level, and those reads cache aggressively.

A directory also carries a marker object named `.dir`, whose content is the ciphertext (§5) of its
own directory ID. It exists so an empty directory is still addressable and so a listing can tell
"empty" from "absent". `.dir` is neither `.obs` nor `.obsd` and **must be skipped when listing**.

### 7.2.1 Listing order (normative)

`list()` returns entries sorted by **UTF-16 code point**, ascending — not by locale collation.

This is normative rather than cosmetic. Locale-aware comparison (`String.localeCompare`,
`Collator`) depends on the host locale and the ICU version, so the browser and the phone returned
the same directory in different orders: JavaScript's default put `empty.bin` before `Photos`, while
Kotlin's `sortedBy` put `Photos` first. Implementations must sort ordinally and leave presentation
order to the UI.

### 7.3 Long names

An implementation MUST refuse to write a name whose `storedName` would exceed
`MAX_STORED_NAME_BYTES` (250). The usable plaintext limit follows from the encoding — a name is
sealed with a 16-byte tag and then base64url-encoded, so

```
maxNameBytes(kind) = floor((250 - len(suffix)) * 3 / 4) - 16
```

which is **168 bytes for a file** and 167 for a directory. The error MUST name the limit; the reason
a 168-byte name is rejected is not guessable from the name the user typed.

> **Withdrawn.** This section previously specified a Cryptomator-style `.c9s` alias:
> `shortName = base32(SHA-256(utf8(storedName))[0..20]) || ".obs.s"`, with the full `storedName`
> written to a sibling `shortName || ".name"` object.
>
> Only the alias half was ever implemented, and only in TypeScript. The sibling object was written by
> nobody, so nothing could recover the real name; and `.obs.s` is not a suffix `kindOf` recognises,
> so `list` skipped those objects entirely. The result was a file that was stored, was readable by
> exact path, and was **invisible to every caller that enumerates** — the file browser, `fsck`, and
> vault export, which omitted it while reporting no failure. Kotlin and C# implemented no shortening
> at all, so the same name resolved to a different object on each platform.
>
> Restoring §7.3 properly means implementing both halves in all three implementations, regenerating
> the vectors, and migrating existing aliases. Until then the limit is a hard bound, because a
> refused write is recoverable and a silently unlisted file is not. `fsck` reports any surviving
> alias as `unreachable-long-name`.

### 7.4 Names that are already in use

A write of user content MUST NOT replace an existing file unless the user chose to replace it. The same
holds for a move and for a restore from the trash. The name to use instead comes from `freeName`:

1. The wanted name, if it is free.
2. Otherwise `stem (n)ext` for n = 2, 3, ... The extension starts at the last dot, unless that dot is the
   first character.
3. If the result is over 168 bytes, whole code points are dropped from the end of the stem until it fits.
   An extension too long to leave room for a stem is treated as part of the stem.

`vectors/freename.json` pins the results. Internal state files that are replaced on purpose are exempt.

### 7.5 Entries that cannot be read

Sync tools leave conflict copies such as `<encName> (1).obs` beside the original. `list` MUST skip a name
that does not decrypt instead of failing, and MUST make the skipped stored names available so the client
can say how many there are. An export records each one as a failure and carries on.

### 7.6 Trash

Deleting a file moves it to `.obscura/trash/<id>`, where `id` is `trs_` followed by b64u of 12 random bytes.
Each item has its own record at `.obscura/trash/<id>.json`:

```json
{ "version": 1, "id": "trs_...", "originalPath": "Photos/a.jpg", "size": 123, "deletedAt": "2026-12-23T15:04:05.000Z" }
```

- **Delete:** write the record, then move the file.
- **Restore:** move the file to `freeName` of its original path, creating folders as needed, then delete the record.
- **Purge:** delete the file, then the record. If the file cannot be deleted, keep the record.
- **List:** newest `deletedAt` first, then by `id`. An item exists if its file exists. A record without a file is
  ignored. A file without a record is still listed, with an unknown original path, and is restored to
  `Recovered/<id>`. A record that cannot be read for a storage reason is an error, not an empty trash.

Versions before 0.6 kept one shared `index.json` in that folder. Readers MUST merge its entries with the
records. Nothing writes it any more, because two deletes at once lost entries from it.

Everything under `.obscura/` is internal and is not shown among the user's files.

---

## 8. Threat model for the format

**Protected against:** the storage provider (Google) reading file contents, filenames, folder names,
or directory structure; anyone who obtains the ciphertext; a fully compromised Obscura server;
changes to the bytes of a file, and reordering, truncation or transplant of its chunks.

**Not protected against (by design or by limitation):**

- **File sizes.** Ciphertext length reveals plaintext length to within 16 bytes per chunk. Padding is
  not implemented in v1. For a photo vault this leaks roughly what a photo library looks like.
- **Access patterns and timing.** The provider sees which objects are read and written, and when.
- **Object count and tree shape.** The number of files, and how many entries share a directory, are
  visible even though names and nesting are not.
- **A compromised unlocked device.** If the vault is unlocked, the master key is in memory.
- **Duplicate filenames within one directory.** Deterministic name encryption reveals equality.
- **Rollback, swapping and removal of whole files.** Content is bound to its vault, not to its name or to a
  version. A storage provider can put back an older copy of a file, exchange two files, or remove one, and
  v1 does not detect it.
- **Rubber-hose / coercion.** There is no duress or decoy vault in v1.

---

## 9. Test vectors

`packages/crypto-core/vectors/*.json` are generated by `npm run vectors -w @obscura/crypto-core` and
are the contract between implementations. Each covers a fixed master key and fixed random inputs:

| Vector | Covers |
|---|---|
| `keywrap.json` | Argon2id → KEK → wrap/unwrap round trip, including passwords that NFKC changes |
| `content.json` | Empty, sub-chunk, exact-chunk-multiple, and multi-chunk files |
| `filename.json` | Determinism, per-directory divergence |
| `dirhash.json` | Directory ID → physical path |
| `freename.json` | The name used when the wanted one is taken (section 7.4) |
| `vault.json` | **A complete vault** — manifest, directory markers, pointers, and files |

**The Kotlin implementation MUST pass the same vectors.** A vector mismatch is a release blocker —
it means an Android-written vault will not open on the web, or vice versa.

### 9.1 Why `vault.json` exists

The first four vectors cover primitives, and primitives are not enough. Two implementations can
agree on every cipher and still disagree on how a *vault* is assembled — marker naming, pointer
content, path hashing, manifest validation, listing order. That kind of divergence is silent: the
phone writes a vault the browser cannot list, and it surfaces only after a user has trusted it with
their photos.

So `vault.json` carries a whole byte-fixed vault: every stored object as hex, the password and
Argon2 parameters that open it, and the expected listing of each directory, the expected plaintext
of each file, and the expected result of four ranged reads. Both implementations load the objects
into a backend, unlock, and assert all of it — then write a new file in and re-read it, proving the
fixture is a live vault rather than a decodable blob.

It earned this section on its first run by catching the listing-order divergence in §7.2.1.
