/**
 * Generates the cross-implementation test vectors in ../vectors.
 *
 * These are the contract between the TypeScript and Kotlin implementations. A vector mismatch means
 * an Android-written vault will not open on the web (or vice versa) — treat it as a release blocker,
 * not a rounding error.
 *
 * Everything here is deterministic: fixed keys, fixed nonces, fixed inputs. Re-running must produce
 * byte-identical output, so a diff in `git status` after `npm run vectors` signals a format change.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { gcm } from "@noble/ciphers/aes.js";
import {
  MasterKey,
  buildHeader,
  deriveKekFromPassword,
  deriveKekFromPrf,
  deriveKekFromRecovery,
  directoryPath,
  encryptChunk,
  encryptName,
  freeName,
  fromHex,
  PHRASE_ENTROPY_BYTES,
  PHRASE_WORD_COUNT,
  phraseFingerprint,
  secretToPhrase,
  toB64u,
  toHex,
  utf8,
} from "../src/index.ts";

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "vectors");
mkdirSync(OUT_DIR, { recursive: true });

/** Fixed 64-byte master key: encKey = 0x00..0x1f, macKey = 0x20..0x3f. */
const MASTER_KEY_HEX =
  "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f" +
  "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f";
const masterKey = MasterKey.fromRaw(fromHex(MASTER_KEY_HEX));
const VAULT_ID = "vlt_0123456789abcdef";

function write(name: string, value: unknown): void {
  writeFileSync(join(OUT_DIR, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
  console.log(`wrote vectors/${name}`);
}

// ── KDF + key wrapping ────────────────────────────────────────────────────────
const kdfSalt = fromHex("aa".repeat(32));

const UNICODE_PASSWORDS: Array<[string, string]> = [
  ["superscript", "caf\u00b2 1234"],
  ["micro sign and fraction", "prix 50 \u00b5m \u00bd"],
  ["ellipsis", "wait\u2026 what"],
  ["decomposed accents", "Gro\u0308\u00dfe-7-e\u0301te\u0301"],
  ["full-width", "\uff50\uff41\uff53\uff53\uff11\uff12\uff13"],
  ["no-break space", "two\u00a0words"],
];

write("keywrap.json", {
  description:
    "KEK derivation for each unlock method, plus a fixed-nonce AES-256-GCM seal of the master key.",
  masterKeyHex: MASTER_KEY_HEX,
  vaultId: VAULT_ID,
  saltHex: toHex(kdfSalt),
  cases: [
    {
      name: "argon2id password (test-cost parameters)",
      method: "password",
      password: "correct horse battery staple",
      params: { m: 1024, t: 1, p: 1 },
      kekHex: toHex(deriveKekFromPassword("correct horse battery staple", kdfSalt, { m: 1024, t: 1, p: 1 })),
    },
    {
      name: "argon2id password (mobile profile)",
      method: "password",
      password: "hunter2",
      params: { m: 32768, t: 4, p: 1 },
      kekHex: toHex(deriveKekFromPassword("hunter2", kdfSalt, { m: 32768, t: 4, p: 1 })),
    },
    // Passwords whose typed form differs from its NFKC form. Without these, an implementation whose
    // normalisation silently does nothing passes every vector and refuses its users' passwords.
    ...UNICODE_PASSWORDS.map(([name, password]) => ({
      name: `argon2id password (${name})`,
      method: "password",
      password,
      params: { m: 1024, t: 1, p: 1 },
      kekHex: toHex(deriveKekFromPassword(password, kdfSalt, { m: 1024, t: 1, p: 1 })),
    })),
    {
      name: "hkdf recovery secret",
      method: "recovery",
      secretHex: "bb".repeat(32),
      kekHex: toHex(deriveKekFromRecovery(fromHex("bb".repeat(32)), kdfSalt)),
    },
    {
      name: "hkdf webauthn prf output",
      method: "passkey",
      secretHex: "cc".repeat(32),
      kekHex: toHex(deriveKekFromPrf(fromHex("cc".repeat(32)), kdfSalt)),
    },
  ],
  seal: (() => {
    const kek = fromHex("dd".repeat(32));
    const nonce = fromHex("0102030405060708090a0b0c");
    const wrapId = "wrp_fixed000000000000";
    const aad = utf8(`obscura/v1/wrap|${VAULT_ID}|${wrapId}|password`);
    return {
      kekHex: toHex(kek),
      nonceHex: toHex(nonce),
      wrapId,
      wrapType: "password",
      aadUtf8: `obscura/v1/wrap|${VAULT_ID}|${wrapId}|password`,
      ciphertextHex: toHex(gcm(kek, nonce, aad).encrypt(masterKey.raw)),
    };
  })(),
});

// ── Content encryption ────────────────────────────────────────────────────────
// A deliberately tiny chunk size keeps multi-chunk vectors small enough to read by eye.
const CHUNK_SIZE = 128;
const fixed = {
  fileKey: fromHex("11".repeat(32)),
  nonceSeed: fromHex("2233445566778899"),
  headerNonce: fromHex("aabbccddeeff001122334455"),
};

function contentVector(label: string, plaintext: Uint8Array) {
  const { bytes, header } = buildHeader(
    masterKey.encKey,
    VAULT_ID,
    plaintext.length,
    CHUNK_SIZE,
    fixed,
  );
  const parts: string[] = [toHex(bytes)];
  for (let i = 0; i < header.chunkCount; i++) {
    parts.push(toHex(encryptChunk(header, i, plaintext.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE))));
  }
  return {
    name: label,
    plaintextSize: plaintext.length,
    plaintextHex: toHex(plaintext),
    chunkCount: header.chunkCount,
    headerHex: parts[0],
    ciphertextHex: parts.join(""),
  };
}

/** Deterministic filler so vectors do not depend on the CSPRNG. */
function pattern(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 37 + 11) & 0xff;
  return out;
}

write("content.json", {
  description:
    "Chunked AES-256-GCM content encryption with fixed fileKey/nonceSeed/headerNonce and a 128-byte chunk size.",
  masterKeyHex: MASTER_KEY_HEX,
  vaultId: VAULT_ID,
  chunkSize: CHUNK_SIZE,
  fixed: {
    fileKeyHex: toHex(fixed.fileKey),
    nonceSeedHex: toHex(fixed.nonceSeed),
    headerNonceHex: toHex(fixed.headerNonce),
  },
  cases: [
    contentVector("empty file", new Uint8Array(0)),
    contentVector("single byte", pattern(1)),
    contentVector("sub-chunk", pattern(100)),
    contentVector("exactly one chunk", pattern(CHUNK_SIZE)),
    contentVector("one chunk plus one byte", pattern(CHUNK_SIZE + 1)),
    contentVector("three chunks and a remainder", pattern(CHUNK_SIZE * 3 + 7)),
  ],
});

// ── Free names ────────────────────────────────────────────────────────────────
// What a client calls a file when its name is already used. Shared so that the same clash resolves
// to the same name on every device.
write("freename.json", {
  description:
    "Name chosen when `wanted` is already in `taken`. Never replaces, never exceeds the 168-byte limit.",
  cases: [
    { wanted: "photo.jpg", taken: [] as string[] },
    { wanted: "photo.jpg", taken: ["photo.jpg"] },
    { wanted: "photo.jpg", taken: ["photo.jpg", "photo (2).jpg", "photo (3).jpg"] },
    { wanted: "archive.tar.gz", taken: ["archive.tar.gz"] },
    { wanted: "README", taken: ["README"] },
    { wanted: ".bashrc", taken: [".bashrc"] },
    { wanted: "trailing.", taken: ["trailing."] },
    { wanted: "\u5199\u771f.heic", taken: ["\u5199\u771f.heic"] },
    { wanted: `${"x".repeat(164)}.jpg`, taken: [`${"x".repeat(164)}.jpg`] },
    { wanted: `${"\u{1f600}".repeat(41)}.jpg`, taken: [`${"\u{1f600}".repeat(41)}.jpg`] },
    { wanted: `a.${"y".repeat(166)}`, taken: [`a.${"y".repeat(166)}`] },
  ].map((entry) => ({ ...entry, free: freeName(entry.wanted, (name) => entry.taken.includes(name)) })),
});

// ── Filenames ─────────────────────────────────────────────────────────────────
write("filename.json", {
  description:
    "Deterministic AES-256-GCM-SIV filename encryption. Same name + same directory must always " +
    "produce the same stored name; different directories must diverge.",
  masterKeyHex: MASTER_KEY_HEX,
  cases: [
    { dirId: "", name: "photo.jpg", kind: "file", storedName: encryptName(masterKey, "", "photo.jpg") },
    { dirId: "", name: "photo.jpg", kind: "directory", storedName: encryptName(masterKey, "", "photo.jpg", "directory") },
    { dirId: "dir-one", name: "photo.jpg", kind: "file", storedName: encryptName(masterKey, "dir-one", "photo.jpg") },
    { dirId: "dir-two", name: "photo.jpg", kind: "file", storedName: encryptName(masterKey, "dir-two", "photo.jpg") },
    { dirId: "", name: "Ordner mit Umlauten äöü.txt", kind: "file", storedName: encryptName(masterKey, "", "Ordner mit Umlauten äöü.txt") },
    { dirId: "", name: "写真.heic", kind: "file", storedName: encryptName(masterKey, "", "写真.heic") },
  ],
});

// ── Directory hashing ─────────────────────────────────────────────────────────
write("dirhash.json", {
  description: "Directory ID → physical storage path. Hides tree shape and path depth.",
  macKeyHex: toHex(masterKey.macKey),
  cases: ["", "dir-one", "dir-two", "AAAAAAAAAAAAAAAAAAAAAA"].map((dirId) => ({
    dirId,
    path: directoryPath(masterKey.macKey, dirId),
  })),
});

// ── Recovery phrase ───────────────────────────────────────────────────────────
//
// A phrase written down on the phone must open the vault in the browser. That is a *user-visible*
// cross-implementation contract, unlike the primitives above, and it fails in the worst possible
// place: the one time someone reaches for the phrase is the day they have already lost the
// password. The rejection cases matter as much as the encodings — an implementation that silently
// accepts a bad checksum would let someone file away a phrase that does not work.

write("mnemonic.json", {
  description:
    "24-word BIP-39 recovery phrases over the English wordlist. Encodes the same 32-byte recovery " +
    "secret used by the hkdf recovery wrap; both implementations must round-trip every case and " +
    "reject every invalid one.",
  wordCount: PHRASE_WORD_COUNT,
  entropyBytes: PHRASE_ENTROPY_BYTES,
  wordlistSha256: "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda",
  saltHex: toHex(kdfSalt),
  cases: [
    "00".repeat(32),
    "ff".repeat(32),
    "bb".repeat(32),
    "0123456789abcdef".repeat(4),
    toHex(pattern(32)),
    "80" + "00".repeat(31),
    "00".repeat(31) + "01",
  ].map((hex) => {
    const secret = fromHex(hex);
    const phrase = secretToPhrase(secret);
    return {
      secretHex: hex,
      phrase,
      fingerprint: phraseFingerprint(secret),
      // The KEK the phrase ultimately produces, so a Kotlin round-trip failure is caught at the
      // point it would actually matter rather than at the string comparison.
      recoveryKekHex: toHex(deriveKekFromRecovery(secret, kdfSalt)),
    };
  }),
  /** Inputs every implementation must accept as equivalent to the first case above. */
  tolerated: (() => {
    const canonical = secretToPhrase(fromHex("bb".repeat(32)));
    const words = canonical.split(" ");
    return [
      { name: "upper case", input: canonical.toUpperCase() },
      { name: "ragged whitespace", input: `  ${words.join("\n  ")}\t` },
      { name: "numbered list", input: words.map((w, i) => `${i + 1}. ${w}`).join("\n") },
      { name: "four-letter abbreviations", input: words.map((w) => w.slice(0, 4)).join(" ") },
    ].map((entry) => ({ ...entry, secretHex: "bb".repeat(32) }));
  })(),
  /** Inputs every implementation must reject, and why. */
  rejected: (() => {
    const words = secretToPhrase(fromHex("bb".repeat(32))).split(" ");
    const swapped = [...words];
    [swapped[0], swapped[1]] = [swapped[1] as string, swapped[0] as string];
    return [
      { name: "too few words", reason: "length", input: words.slice(0, 23).join(" ") },
      { name: "too many words", reason: "length", input: `${words.join(" ")} ${words[0]}` },
      { name: "not a wordlist word", reason: "word", input: [...words.slice(0, 23), "obscura"].join(" ") },
      { name: "ambiguous abbreviation", reason: "word", input: [...words.slice(0, 23), "ac"].join(" ") },
      { name: "adjacent words swapped", reason: "checksum", input: swapped.join(" ") },
    ];
  })(),
});

// ── A whole vault ─────────────────────────────────────────────────────────────
//
// The vectors above prove the primitives agree. They do *not* prove the two implementations agree
// on the thing that actually breaks: how files, directories, markers, and the manifest fit together
// into a vault. A mismatch there is silent — the phone writes a vault the browser cannot list — and
// only surfaces after a user has trusted it with their photos.
//
// So this emits a complete, byte-fixed vault. Both implementations must unlock it with the password
// and see the same tree, the same file contents, and the same sizes.
//
// Built by hand rather than by calling Vault.create(), because creation randomises the vault id,
// master key, salts, nonces, and directory ids — and a fixture that changes every run cannot be a
// fixture. Every value below is pinned.

const VAULT_PASSWORD = "correct horse battery staple";
const VAULT_ARGON2 = { m: 1024, t: 1, p: 1 }; // test cost: this fixture is run on every build
const VAULT_CHUNK_SIZE = 1024; // above the manifest minimum; small enough to force four chunks

/** Fixed per-file crypto material, varied by index so no two files share a nonce. */
function fixedFor(index: number) {
  const byte = (n: number) => Uint8Array.from({ length: n }, (_, i) => (index * 31 + i * 7 + 3) & 0xff);
  return { fileKey: byte(32), nonceSeed: byte(8), headerNonce: byte(12) };
}

let fileCounter = 0;

function encryptDeterministic(plaintext: Uint8Array): Uint8Array {
  const { bytes, header } = buildHeader(
    masterKey.encKey,
    VAULT_ID,
    plaintext.length,
    VAULT_CHUNK_SIZE,
    fixedFor(fileCounter++),
  );
  const parts: Uint8Array[] = [bytes];
  for (let i = 0; i < header.chunkCount; i++) {
    parts.push(
      encryptChunk(header, i, plaintext.subarray(i * VAULT_CHUNK_SIZE, (i + 1) * VAULT_CHUNK_SIZE)),
    );
  }
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const objects: Record<string, string> = {};

function putObject(path: string, data: Uint8Array): void {
  objects[path] = toHex(data);
}

/** Directory marker, exactly as Vault.ensureDirectory writes it. */
function putDirectoryMarker(dirId: string): void {
  putObject(`${directoryPath(masterKey.macKey, dirId)}/.dir`, encryptDeterministic(utf8(dirId)));
}

/** Directory pointer: the parent stores the child's id, encrypted, under the child's stored name. */
function putDirectory(parentDirId: string, name: string, childDirId: string): void {
  const storedName = encryptName(masterKey, parentDirId, name, "directory");
  putObject(
    `${directoryPath(masterKey.macKey, parentDirId)}/${storedName}`,
    encryptDeterministic(utf8(childDirId)),
  );
  putDirectoryMarker(childDirId);
}

function putFile(dirId: string, name: string, plaintext: Uint8Array): void {
  const storedName = encryptName(masterKey, dirId, name);
  putObject(`${directoryPath(masterKey.macKey, dirId)}/${storedName}`, encryptDeterministic(plaintext));
}

// Pinned directory ids. Real ones are random base64url; these just have to be stable.
const DIR_PHOTOS = "ZGlyLXBob3Rvcw";
const DIR_2019 = "ZGlyLXR3ZW50eS0xOQ";

putDirectoryMarker(""); // root
putDirectory("", "Photos", DIR_PHOTOS);
putDirectory(DIR_PHOTOS, "2019", DIR_2019);

const README = utf8("Obscura cross-implementation fixture.\nIf you can read this, both sides agree.\n");
// Spans four chunks at the fixture chunk size, so chunk indexing and the final short chunk
// are both exercised rather than assumed.
const MULTI_CHUNK = pattern(VAULT_CHUNK_SIZE * 3 + 45);

putFile("", "readme.txt", README);
putFile("", "empty.bin", new Uint8Array(0));
putFile(DIR_2019, "IMG_0001.JPG", MULTI_CHUNK);
putFile(DIR_2019, "写真.heic", utf8("unicode name, short body"));

const passwordKek = deriveKekFromPassword(VAULT_PASSWORD, kdfSalt, VAULT_ARGON2);
const WRAP_ID = "wrp_fixture0000000000";
const WRAP_NONCE = fromHex("000102030405060708090a0b");
const wrapCiphertext = gcm(
  passwordKek,
  WRAP_NONCE,
  utf8(`obscura/v1/wrap|${VAULT_ID}|${WRAP_ID}|password`),
).encrypt(masterKey.raw);

const vaultManifest = {
  format: "OBSCURA-1",
  version: 1,
  vaultId: VAULT_ID,
  createdAt: "2026-01-01T00:00:00.000Z",
  content: { chunkSize: VAULT_CHUNK_SIZE },
  keyWraps: [
    {
      id: WRAP_ID,
      type: "password",
      label: "password",
      kdf: { alg: "argon2id", ...VAULT_ARGON2, salt: toB64u(kdfSalt) },
      nonce: toB64u(WRAP_NONCE),
      ciphertext: toB64u(wrapCiphertext),
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ],
};

const manifestText = `${JSON.stringify(vaultManifest, null, 2)}\n`;
putObject("vault.obscura.json", utf8(manifestText));

write("vault.json", {
  description:
    "A complete OBSCURA-1 vault. Load `objects` into any backend, unlock with `password`, and the " +
    "listing, file contents, and sizes below must all match. This is the check that catches " +
    "path-layout and directory-marker divergence, which the primitive vectors cannot.",
  password: VAULT_PASSWORD,
  argon2: VAULT_ARGON2,
  vaultId: VAULT_ID,
  chunkSize: VAULT_CHUNK_SIZE,
  manifest: manifestText,
  objects,
  expected: {
    listings: {
      "": [
        // Code-point order, matching Vault.list on both platforms. Uppercase sorts before
        // lowercase; a locale-aware sort would put "empty.bin" first and the two would diverge.
        { name: "Photos", kind: "directory" },
        { name: "empty.bin", kind: "file" },
        { name: "readme.txt", kind: "file" },
      ],
      Photos: [{ name: "2019", kind: "directory" }],
      "Photos/2019": [
        { name: "IMG_0001.JPG", kind: "file" },
        { name: "写真.heic", kind: "file" },
      ],
    },
    files: {
      "readme.txt": toHex(README),
      "empty.bin": "",
      "Photos/2019/IMG_0001.JPG": toHex(MULTI_CHUNK),
      "Photos/2019/写真.heic": toHex(utf8("unicode name, short body")),
    },
    // Ranged reads must land on the same bytes on both platforms — this is what video seeking
    // depends on, and an off-by-one in chunk arithmetic would only show up here.
    ranges: [
      { path: "Photos/2019/IMG_0001.JPG", start: 0, length: 10, hex: toHex(MULTI_CHUNK.subarray(0, 10)) },
      { path: "Photos/2019/IMG_0001.JPG", start: 1023, length: 2, hex: toHex(MULTI_CHUNK.subarray(1023, 1025)) },
      { path: "Photos/2019/IMG_0001.JPG", start: 1024, length: 1024, hex: toHex(MULTI_CHUNK.subarray(1024, 2048)) },
      { path: "Photos/2019/IMG_0001.JPG", start: 3000, length: 117, hex: toHex(MULTI_CHUNK.subarray(3000, 3117)) },
    ],
  },
});

console.log("\nAll vectors written. Kotlin must reproduce these byte-for-byte.");
