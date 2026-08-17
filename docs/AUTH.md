# Obscura — Authentication & Authorisation Design

Two separate systems that are easy to conflate and dangerous to merge:

| | **Vault unlock** | **Account access** |
|---|---|---|
| Protects | The master key, i.e. the data | The server account, sync metadata, device list |
| Enforced by | Cryptography, on-device | The Obscura server |
| Works offline | Yes | No |
| Server involvement | **None** | Total |
| Factors | Password, passkey (PRF), device biometric, recovery code | Passkey, or password + TOTP |

The rule that follows: **a server compromise must not decrypt one byte.** Every design decision below
serves that.

---

## 1. Vault unlock

The master key (`CRYPTO-SPEC.md` §2) is wrapped once per enrolled method. Any one unwraps it.

### 1.1 Password — mandatory

Argon2id with m=64 MiB, t=3, p=1. On low-memory Android devices the parameters may be reduced, but
they are recorded *per wrap*, so a vault created on a phone still opens on the web with whatever
parameters it was created with. Never silently downgrade an existing wrap.

The password never leaves the device, and the server never sees it, a hash of it, or the derived KEK.

### 1.2 Recovery code — mandatory at creation

256 bits of entropy, rendered as Crockford Base32 in groups of five. Presented exactly once, during
vault creation, behind a typed confirmation.

This is the ugly, non-negotiable part of zero-knowledge storage: if the user loses both password and
recovery code, the data is gone, and nobody — not Google, not us — can recover it. Say that in plain
words in the UI. Do not let the user skip past it with a checkbox they will not read.

### 1.3 Passkey — optional, and the interesting one

A plain WebAuthn assertion proves *presence*; it does not yield a stable secret, so it cannot unlock
encryption on its own. The **PRF extension** (CTAP2 `hmac-secret`) does: given a fixed salt, the
authenticator returns a stable 32-byte secret that never leaves it.

```
prf     = navigator.credentials.get({ …, extensions: { prf: { eval: { first: salt } } } })
kek     = HKDF-SHA256(prf.results.first, salt = wrapSalt, info = "obscura/v1/passkey", 32)
```

That KEK wraps a copy of the master key, exactly like the password does.

Availability is good but not universal (Chrome/Android and Safari 18+ support PRF; some
authenticators and older platforms do not). So:

- Feature-detect PRF at enrolment. If absent, offer passkey for *account login only* and say why.
- Passkey unlock is always additive. Password unlock is never removed.

### 1.4 Android device unlock — optional

An AES-256 key in Android Keystore, in StrongBox where available, marked
`setUserAuthenticationRequired(true)` and `setInvalidatedByBiometricEnrollment(true)`. It is used
directly as a KEK; it is non-exportable, so this wrap is meaningful only on that device. Enrolling a
new fingerprint invalidates the key and the wrap — that is the desired behaviour, and the app must
handle `KeyPermanentlyInvalidatedException` by falling back to password rather than crashing.

### 1.5 Revocation

Removing a wrap removes that method's ability to unlock **future** reads of the manifest — but anyone
who already extracted the master key still has it. Genuine revocation after a suspected master-key
compromise requires rotating the master key and re-encrypting the bucket. The UI must not imply that
"remove device" is a security boundary; it is hygiene, and a full re-key is the real remedy.

---

## 2. Account access

The account layer exists so the web console can work, devices can be enrolled, and buckets can
eventually be shared. It guards *metadata and coordination*, never plaintext.

### 2.1 Primary: passkey

WebAuthn discoverable credentials, user-verification required. Phishing-resistant, no shared secret
on the server, no password to breach. This is the default path and the one the onboarding flow
should push.

### 2.2 Fallback: password + TOTP

For users without a passkey-capable device.

- Account password is **distinct from the vault password** and is stored server-side as an Argon2id
  hash. Reusing the vault password here would hand the server material related to the vault KEK; the
  UI must actively prevent it (reject a match client-side before submission).
- TOTP per RFC 6238: SHA-1, 6 digits, 30-second step, ±1 step drift. Enrolment secret is 160 bits.
- Ten single-use backup codes, stored hashed.
- Replay protection: the last accepted step counter is persisted per user and a code is accepted only
  once.

### 2.3 <a id="why-totp-is-not-a-key-factor"></a>Why TOTP is not a key factor

The tempting design is "require the 6-digit code to open the vault". It does not work, and shipping a
version that *looks* like it works is worse than not shipping it.

A TOTP code is a 6-digit function of a shared secret and the clock. To use it in key derivation you
would need the secret, and the secret would have to live somewhere the client can reach it —
which means either the server holds it (server can now derive the KEK: zero-knowledge is gone) or the
device holds it (it is just an extra local file, and an attacker with the device has both). Either
way it adds no cryptographic strength to the vault.

What TOTP *does* legitimately protect:

- Logging in to the web console.
- Authorising a new device onto the account.
- Downloading the wrapped-key blob from the server (an attacker who cannot fetch the wrap has nothing
  to run a password cracker against — this is real, meaningful defence in depth).
- Any share, invite, or destructive account operation.

So: MFA is enforced, it is genuinely useful, and it is honestly labelled. The settings screen should
say "Protects your account and sync" under MFA, and "Protects your files" under vault unlock.

### 2.4 Step-up

Re-authentication (fresh passkey assertion or fresh TOTP) is required for: enrolling a device,
removing a key wrap, changing MFA settings, rotating a master key, deleting a bucket. Sessions are
15-minute access JWTs plus rotating refresh tokens bound to a device record, with reuse detection.

---

## 3. Enrolling a second device

The problem: the new device needs the master key, and the server must not see it.

1. New device generates an ephemeral X25519 keypair and shows its public key as a QR code plus a
   short numeric fingerprint.
2. An already-unlocked device scans it, and the user compares the fingerprint out-of-band (both
   screens show the same six digits — this is what stops a server-side MITM).
3. The unlocked device performs X25519, derives a transport key via HKDF, and encrypts the master key
   to it.
4. The blob is relayed through the server, which sees only ciphertext, and is deleted after one
   retrieval or 5 minutes.
5. The new device decrypts, then immediately writes its own local wrap (biometric/device key).

If the two devices are not physically together, the fallback is the ordinary one: enter the vault
password on the new device. The QR flow is a convenience, not a requirement.

---

## 4. Rate limiting and lockout

| Surface | Policy |
|---|---|
| Local vault unlock | Exponential backoff in-process (1s, 2s, 4s … capped at 60s). No lockout — the ciphertext is offline anyway, so a lockout only inconveniences the legitimate user. Argon2id cost is the real defence. |
| Account login | 5 failures per account per 15 min, plus a per-IP bucket; generic error text that does not distinguish "no such account" from "wrong password" |
| TOTP verification | 5 attempts per session, then the session is invalidated |
| Wrapped-key fetch | Authenticated + MFA-gated, and rate limited per account |

---

## 5. Implementation checklist

- [ ] Argon2id parameters recorded per wrap, never silently downgraded
- [ ] Recovery code shown once, with typed confirmation, at vault creation
- [ ] PRF feature detection before offering passkey **unlock** (vs passkey login)
- [ ] Vault password ≠ account password, enforced client-side
- [ ] Master key zeroed on lock, on app background, and on process death
- [ ] `FLAG_SECURE` on Android for vault content screens
- [ ] Auto-lock on timeout and on screen-off, both configurable
- [ ] TOTP replay protection via persisted last-accepted step
- [ ] Device-enrolment fingerprint comparison is mandatory, not skippable
- [ ] No key material in logs, crash reports, or analytics — verified by a CI grep, not by intent
