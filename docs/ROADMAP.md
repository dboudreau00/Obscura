# Obscura: roadmap

What works today is in the [README](../README.md). This page lists what is missing, the most important first.

## Not proven yet

The tests cover everything below as far as a machine without the real thing can. Somebody has to do the rest.

- **An independent review of the format.** Three implementations that agree prove that they match each other. They do not prove
  that the design is sound.
- **Real Google.** Sign-in, Drive, quota and old versions have only met a stand-in. That takes an OAuth client, and nobody has
  made one for this project yet.
- **Real phones.** The Android app has only run on an emulator: no camera, no SD card, no maker's own battery saver.
- **Real passkeys.** Tested with Chrome's virtual authenticator, not with Windows Hello, a phone or a key.
- **Safari, Firefox and macOS.** Firefox and Safari cannot open a folder from the console at all.
- **People who did not write this.** Losing the password and the phrase loses the files, and no test can tell whether that is understood.

## Decisions to make

Each of these changes the format or weakens a promise, so none of them happens in passing.

- **Backing up while the phone is locked.** New photos wait for the next unlock today. A key that can add files and not read them
  (X25519, the private half inside the vault) would lift that. It adds a second kind of file key to the format.
- **Noticing a provider that serves an old copy.** Whoever stores the vault can put back an older state of it, or of one file, and nothing
  notices (`CRYPTO-SPEC.md` section 8). A signed list of what the vault holds would show it, and would have to survive two devices
  writing at once.
- **Folder ids that follow from the name.** Two devices that create the same folder while apart end up with two folders of one name. Ids
  derived from the parent and the name would make them the same folder. They would also have to survive a rename.
- **Hiding file sizes.** Sizes show to the byte, which can identify a known file. Padding costs storage, and adding it later is a new
  format version.
- **Google sign-in.** The console uses the flow for pages without a server. Google still documents it and advises against it. The one it
  recommends needs Google's script in the page and a server that holds a secret and sees the tokens.

## Next

- Small pictures that stay. They are made again after every unlock, from the whole photo each time, which is slow for a vault in Google
  Drive. Encrypted ones in the vault would fix that and add to the format.
- Pictures of videos. A video has a sign and no frame.
- Unlocking with a fingerprint on the phone, handled properly when the enrolled fingers change.
- A QR code for adding the two-factor secret to an authenticator, and a page for account passkeys. The server supports both.
- Adding a device by scanning a code. The server has the relay for it, and no app uses it.
- More homes: WebDAV and S3-compatible storage. The storage interface is small and has a shared test suite.
- Signed installers. Windows and macOS warn about the desktop app until somebody pays for certificates.

## Withdrawn

- **Encrypting files that are already in Google Drive.** It worked against the stand-in and is gone since 0.6. The provider had the
  plaintext before, nobody could check that old versions were gone, and a mistake destroyed the only copy.
- **Import through the Google Photos Picker.** Its answers cannot be read from a page in a browser. Google Takeout stays, and brings the
  whole library with its locations.
- **Shortening long file names under an alias.** `CRYPTO-SPEC.md` section 7.3 has the reason.

## Out of scope

Sharing between people, vaults for a team, decoy vaults, and an iOS app.
