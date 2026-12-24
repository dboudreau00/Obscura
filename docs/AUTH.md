# Obscura: unlocking a vault and signing in

Two separate systems that are easy to confuse and dangerous to merge:

| | **Unlocking a vault** | **Signing in to an account** |
|---|---|---|
| Protects | The master key, so the files | A copy of the wrapped keys, and the account itself |
| Enforced by | Cryptography, on the device | The Obscura server |
| Works offline | Yes | No |
| Needed | Always | Never. An account is optional |
| Methods | Password, recovery phrase, passkey (PRF, web) | Password with optional two-factor. The server also takes passkeys |

The rule behind everything below: **a stolen server must not decrypt one byte.**

---

## 1. Unlocking a vault

The master key (`CRYPTO-SPEC.md` section 2) is wrapped once per method. Any one of them opens the vault.

### 1.1 Password, always there

Argon2id with 64 MiB and 3 passes on the web and the desktop, 32 MiB and 4 passes on a phone. The cost is
recorded with each wrap, so a vault made on a phone opens everywhere else. Changing the password uses the cost of
the device it is changed on.

The password never leaves the device. The server never sees it, a hash of it, or the key derived from it.

### 1.2 Recovery phrase, made with the vault

256 bits, shown as 24 words from the BIP-39 list. It is shown once, alone on the screen, and stays there until a few of
the words have been typed back. If that is interrupted, the app says so after the next unlock until a new phrase is made and confirmed.

In all three apps the phrase also replaces a forgotten password. It is as good a proof as the old password, because either opens the vault by
itself. An open vault is no proof, or somebody at your unlocked computer could set a new password.

Without the password and without the phrase the files are gone, and nobody can bring them back. The app says so in
those words.

### 1.3 Passkey, optional, in the web console

A normal passkey sign-in proves presence. It gives no stable secret, so it cannot decrypt anything. The WebAuthn **PRF
extension** does: for a fixed salt the authenticator returns the same 32 bytes every time.

```
prf = navigator.credentials.get({ …, extensions: { prf: { eval: { first: salt } } } })
kek = HKDF-SHA256(prf.results.first, salt = wrapSalt, info = "obscura/v1/passkey", 32)
```

That key wraps a copy of the master key, like the password does. Not every authenticator has PRF, so the console checks
when a passkey is added, and the password always stays.

### 1.4 What the format allows and no app offers

`device` wraps, meant for a key held in Android Keystore. The app has no fingerprint unlock. A version of it existed as
code that nothing called, and it was removed in 0.6 instead of being advertised.

### 1.5 Removing a method is not a new key

Taking a password or a passkey away stops it from opening the vault **as it is stored from now on**. It does nothing about a
copy of the vault folder made earlier, which still opens with the old password, and nothing about somebody who already
has the master key. The only remedy for that is a new vault. The apps say this where the change is made.

---

## 2. The account

An account does one thing: it keeps a copy of a vault's wrapped keys on a server you chose, so that a lost or damaged
`vault.obscura.json` can be rebuilt. The files are never there.

### 2.1 Password, with two-factor if you turn it on

- The account password is **not** the vault password. The console refuses to use the same one for both.
- At least 12 characters for new accounts, stored as scrypt (N = 16384, r = 8, p = 1) with a salt per account.
- Two-factor follows RFC 6238: SHA-1, 6 digits, 30 seconds, one step of drift, and each code works once.
- Ten backup codes of 80 bits, each for one use, stored hashed. They can be renewed with a code.
- Turning two-factor on ends every other session. Turning it off takes a code.

### 2.2 Passkey

The server supports it and its tests cover it, but the console has no page for it yet. What the console calls a passkey opens a
vault (section 1.3).

WebAuthn with user verification required. No shared secret on the server, and nothing to phish. Adding one takes a
session that has passed the second factor. Without that rule, somebody with only the password could add a passkey and
skip the second factor for good.

### 2.3 <a id="why-totp-is-not-a-key-factor"></a>Why a code is not a key

"Ask for the 6-digit code to open the vault" sounds good and does not work. Shipping something that looks as if it works
would be worse than leaving it out.

A code is a function of a shared secret and the clock. To use it for deriving a key, the secret has to be where the client
can reach it. If the server holds it, the server can derive the key, and that ends zero knowledge. If the device holds it, it
is one more file next to the vault, and whoever has the device has both.

What a code does protect is the account: signing in, and fetching the wrapped keys. Somebody who cannot fetch a wrapped
key has nothing to run a password cracker against. That is worth having, and the console labels it as protection for the
account and not for the files.

### 2.4 Sessions

Random 256-bit tokens, stored hashed. The access token lasts 15 minutes and the refresh token 30 days. Each refresh token works
once. One that comes back a second time has leaked, so that whole sign-in is ended and the event is written to the activity
list. Sessions can be listed and ended one by one or all at once, and changing the password ends all the others.

### 2.5 Losing the second factor

There is no reset by mail, because the server sends none. Somebody who loses both the authenticator and the backup codes cannot get
into the account again. The vault is not affected: it opens with its own password or phrase. Whoever runs the server can delete
the account from the database.

---

## 3. Adding a device

There is nothing to enrol. A second device opens the same folder and is given the password or the phrase.

The server has a relay for passing an encrypted key from one device to another (`/v1/devices/handoff`). No client uses it yet. A client
that does must show the same short fingerprint on both screens and have the person compare them, because otherwise the server could
put itself in the middle.

---

## 4. Limits

| Where | Limit |
|---|---|
| Unlocking on the web and the desktop | Three tries at full speed, then 1, 2, 4 seconds and so on up to a minute. In memory only. It slows down somebody at your keyboard. It does nothing for a stolen copy, where Argon2id is the defence |
| Sign-in | 8 failures per account and 60 per address in 15 minutes. The answer does not say whether the account exists |
| New accounts | 30 per address in an hour. `OBSCURA_REGISTRATION=closed` stops them |
| Two-factor codes | 8 failures per account in 15 minutes, over all sessions together |
| Account passkeys | 120 attempts per address in 15 minutes |
| Reading wrapped keys | 60 in an hour per account, only with the second factor passed, and each one is in the activity list |

An address limit only works if the server knows the visitor's address. Behind a proxy, set `OBSCURA_TRUST_PROXY`.

The per-account limit has a price: somebody who knows an address can keep its owner from signing in with a password for a
quarter of an hour at a time. Signing in with a passkey is not affected.

---

## 5. What a change here must keep

- The Argon2 cost is recorded per wrap and never taken over from an existing wrap.
- The last way into a vault cannot be removed, neither in the vault nor in the copy on the server.
- The account password and the vault password differ.
- Keys are wiped at lock, and nothing is written afterwards.
- `FLAG_SECURE` stays on in the Android app.
- An accepted code is recorded, so that it cannot be used twice.
- No key, password or phrase in a log, an error report or a request. `tools/check-repo.mjs` looks for it.
