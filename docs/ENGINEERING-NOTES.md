# Engineering notes

For anyone changing this code: the rules that are not obvious from reading it, the decisions that look arbitrary and are
not, and the mistakes already made once. Read the hard rules before touching the format.

## Hard rules

1. **Plaintext never leaves the client.** Encryption happens in an app or in the browser's crypto worker. If a change lets the
   server or a storage provider see a file, a key or a password, the change is wrong, however much simpler it makes things.
2. **The three implementations agree.** A change to the format means new vectors, the Kotlin and C# checks, and the live
   interop leg. Tests passing in one language only prove that the language agrees with itself.
3. **Never report success for something that was not stored.** Refusing a name, a size or a parameter is recoverable: the
   person sees an error and does something else. An object that no listing reaches, or that was encrypted under a wiped key, is
   lost while the app says it is safe. Nearly every serious bug found here so far was of this kind.
4. **A name that is taken is not overwritten**, unless the person said so. `writeFile` fails by default. Spec 7.4.
5. **Absent and unreadable are different answers.** A storage error while looking for a manifest is an error. Turning it into "no
   vault here" leads straight to an offer to create one, and that destroys the only copies of the key.
6. **Google Photos is a source, never a home.** Photos rejects files that are not media, ciphertext dressed up as media breaks its
   rules, and its API can neither overwrite nor delete. The reasoning is in [RESEARCH.md](RESEARCH.md) sections 2 and 3.5.
7. **Nothing plaintext goes to a provider, not even for a moment.** The console could once encrypt files that were in Drive
   already, in place. That was removed in 0.6: the provider had the plaintext before, nobody could check that old versions were
   gone, and a mistake destroyed the only copy.
8. **`drive.file` is the only Google scope.** It covers the files the app created. `drive` and `drive.readonly` are restricted and
   bring a yearly outside security assessment with them.
9. **Never delete from Google Photos.** An import adds. Removing the original is for the person to do.
10. **The `foss` build of the Android app has no Google code.** Anything that needs Play services goes in `src/play`, so that the
    compiler enforces it. The gate also looks inside the built APK.

## Locking

`lock()` sets a flag, then wipes the keys. Every key accessor checks the flag, and a write checks once more right before the
object becomes visible.

The first version only wiped. A backup that was still running went on, encrypted photo after photo under 32 zero bytes, and
reported each as stored. A flag alone is not enough either: the Android worker catches the error of one photo, writes it down as
failed and moves on to the next, which skips the whole rest of the library. "Locked" has to end a run, and the run has to be repeated.

## Names

- `encryptName` refuses what would be longer than 250 bytes when stored: 168 bytes of plain name for a file, 167 for a folder.
  Shortening long names under an alias was tried and withdrawn (spec 7.3). The alias was not recognised by listings, so the file was
  stored, readable by exact path, and invisible to the browser, the check and the export.
- `decryptName` validates again. The tag proves that somebody with the key wrote the name, not that this code did. `.`, `..`, `/`,
  `\` and NUL are refused.
- Names are deterministic (GCM-SIV), so a path can be looked up without decrypting a folder. A random nonce would break every lookup.
- Listings are sorted by UTF-16 code unit in all three languages, never by locale. Collation differs between machines, and the
  same folder came back in two orders. How to present them is up to the interface.
- Two devices that create the same folder at once make two pointers. After writing one, read it back and use the id that is stored.

## Passwords

- NFKC everywhere. Without it a password typed on one system does not open the vault on another.
- C# with `InvariantGlobalization=true` has no Unicode tables. `Normalize` then returns its input and says nothing, so a password with a
  `²` in it opened a vault on the desktop and nowhere else. The setting stays off, dates and numbers in a vault are formatted with
  `InvariantCulture`, and wraps made the old way are repaired at the next unlock (spec 4.2).
- Argon2 parameters come from files that anybody can edit, so they have a ceiling: 1 GiB. Without it `m = 4194304` makes every unlock ask for
  4 GiB, and a phone dies. The floor only rejects what is invalid. An edited cost does not weaken a wrap, it breaks it.
- A new wrap uses the current cost of this build. Taking it from the old wrap would let an edited manifest decide it.
- A phone gives an app a few hundred megabytes at most. A key backup sealed on a phone therefore costs 64 MiB and more passes instead
  of the 512 MiB used elsewhere, and the file says which. `OutOfMemoryError` cannot be caught usefully: it lands on whatever
  thread allocates next, usually the one that draws.
- Changing a password wraps the same master key again. Somebody who copied the folder before can still open that copy with the old
  password. The interface says so, and must go on saying so.

## Format details

- The header is 92 bytes. Its payload is `fileKey[0..32) nonceSeed[32..40) plaintextSize[40..48) chunkSize[48..52)`. Wrong offsets give a
  header that decrypts into nonsense, so check against the vectors.
- `ciphertextSize = 92 + n + 16 * max(1, ceil(n / chunkSize))`. An empty file is 108 bytes.
- Files end in `.obs`, folder pointers in `.obsd`. Anything else is skipped when listing.
- `crypto.getRandomValues` throws above 64 KiB. `randomBytes` works around it in pieces.

## Storage

- **Folder:** write to a temporary name in the same folder, flush, rename. Without the flush, a power cut can leave the new name with no
  content.
- **Android's folder picker** gives a document tree and not a file system. Renaming onto a name that exists does not replace: it
  makes `name (2)`. Mode `"w"` does not truncate, `"wt"` does. `DocumentFile.findFile` took 2.4 seconds per lookup in a folder of a
  thousand files. There is no atomic replace at all. Android 9 renames a document and then reports that it is missing.
- **Browser storage and picked folders** need a queue and a lock shared by all tabs. Without them, two tabs that upload at once lose
  files, and an object can be seen at 0 bytes while it is being written.
- **Drive** answers with 429, 403 and 503 in ordinary use, returns listings in pages and allows two files with one name. It keeps old
  versions of the vault file, which the old password still opens, so they are removed after a password change.
- **Deleting is soft.** Use the trash. Only the owner can read a vault, so there is no support desk that could bring a file back.
  Nothing in the trash expires by itself.
- Every trash item has its own record (spec 7.6). There was one shared index, and two deletes at once lost entries from it.

## The two kinds of cross-check

- `vectors/{keywrap,content,filename,freename,dirhash}.json` pin the building blocks.
- `vectors/vault.json` is a whole vault that every implementation opens, with the same tree, bytes, sizes and partial reads. This is the one
  that catches a difference in layout.
- `tools/interop.mjs` passes one live vault through C#, TypeScript, Kotlin and back to C#. Each leg writes, trashes, restores and
  changes the password for the next one.

`npm run vectors -w @obscura/crypto-core` must change nothing unless the format changed.

## Checking your work

```powershell
pwsh tools/verify.ps1                # everything
pwsh tools/verify.ps1 -Install       # npm ci first, for a fresh clone
pwsh tools/verify.ps1 -SkipAndroid   # no Android SDK on this machine
```

The TypeScript part builds before it checks types or runs tests, and that order matters:

- `crypto-core` is used through `dist/`. In a tree that was never built, the web type check reports missing modules and a dozen
  errors that follow from it.
- The server tests check that the console is served from `apps/web/dist`.

A tree you work in hides both, because the output of last time is still there. They show up in a fresh clone.

## Per language

**TypeScript.** `crypto-core` and the server run under Node's own type stripping, so only erasable syntax: no enums, no parameter
properties, no namespaces. Imports carry `.ts`. `@obscura/crypto-core` has two entries: the root is safe for browsers, and everything that
imports `node:*` belongs in `./node`.

**Kotlin.** `core-crypto` is plain JVM: no Android imports and no coroutines, so that all of it runs in ordinary tests. `StorageBackend` is
therefore blocking, and the app moves the calls off the main thread. The vectors are a declared input of the test task. Before that, a
changed vector left the task "up to date" and nothing ran.

**Android build.** AGP applies Kotlin itself, so adding `org.jetbrains.kotlin.android` is an error. The Compose compiler comes from
`org.jetbrains.kotlin.plugin.compose`. The SDK package `platforms;android-37.1` has to be installed. `core-crypto` must not declare a toolchain: it compiles with the JDK at hand and targets 17
through `options.release`. There is no `local.properties`. Set `ANDROID_HOME`.

**Android at run time.** Reading originals (`setRequireOriginal`) throws without the permission for places, and without it Android wipes the place from every
photo it hands out. A worker must not replace its own unique work, or it cancels itself. Compose hands the text of a covered password field to
screen readers unless it is told not to. The whole journey through the app runs on a device, outside of the gate:
`pwsh tools/verify.ps1 -Phone`.

**C#.** `Obscura.Vectors` and `Obscura.UiTests` are console programs that return an exit code. Smart App Control on Windows can stop `dotnet
test` from finding any test, and it then reports success. In a window, call `InitializeComponent()` and not `AvaloniaXamlLoader.Load(this)`:
the loader does not connect the named controls. Avalonia 12 draws placeholder text too faintly for this background, and a style puts it back. Without a display it needs `Avalonia.HarfBuzz` to draw text. On Linux the app
needs libicu, and .NET reports a full disk there without an error code.

## Pictures

- **Read the size before decoding.** A decoder trusts what the file says about itself. All clients read the header first and refuse
  above the limits in `ARCHITECTURE.md` section 4. For a GIF the first frame counts as well, and for AVIF and HEIC the largest of all sizes
  in the file.
- **Turn it the way the camera says.** Decoders differ in whether they do that themselves. Doing it twice looks like not doing it.
- **Drop them before the vault counts as locked.** That includes those still being drawn. In the console every address of a picture is
  handed out and taken back in one place (`pictures.ts`), because an address works for as long as nobody takes it back.
- **Nothing on disk.** No cache folder, no temporary file. A small picture gives away as much as the photo.
- **They wait for everything else.** Opening, storing and locking come first.

## The Reactive UI

An optional mode of the console with more motion, off by default. Every rule in `reactive.css` sits under `[data-ui="reactive"]`, so
switching it off restores exactly what was there. It reads no keys and sends nothing to the worker.

`strength.ts` is feedback while typing and not an estimate of how hard a password is to guess. It has no dictionary, and its labels
describe what was typed. Do not turn them into promises.

Entrance animations use `fill-mode: backwards`, never `both` or `forwards`. A filled transform stays behind as an identity matrix, which
still makes a stacking context, and every panel then hides its own pop-ups behind the next panel.

## Written on Windows, checked on Linux

`.gitattributes` keeps `android/gradlew` on LF, and git has to record it as executable. With CRLF the kernel looks for an interpreter that
does not exist. Without the bit every Gradle job ends with exit code 126.

```bash
git ls-files -s android/gradlew        # 100755
git update-index --chmod=+x android/gradlew
```

`tools/check-repo.mjs` checks both.
