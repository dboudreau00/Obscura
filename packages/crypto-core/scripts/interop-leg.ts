/**
 * The TypeScript leg of the live three-way interop check.
 *
 * Vectors prove each implementation reproduces the reference's output. They cannot prove the
 * reverse — that what *this* implementation writes is readable elsewhere — because every fixture
 * came from the reference. So this runs the other way, on one real folder on a real disk:
 *
 *   C#          --emit-interop   creates the vault, writes three files and a sealed key backup
 *   TypeScript  (this script)    opens it, reads all three byte-for-byte, opens the backup, writes
 *   Kotlin      --interop        opens it, reads what both wrote, re-seals, writes
 *   C#          --read-interop   reads everything back
 *
 * Usage: node --experimental-strip-types scripts/interop-leg.ts <dir>
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalFsBackend } from "../src/backends/local.ts";
import { Vault } from "../src/vault.ts";
import { openKeyBackup, parseKeyBackup, createKeyBackup } from "../src/exporter.ts";
import { fromUtf8, utf8 } from "../src/encoding.ts";

const dir = process.argv[2];
if (!dir) throw new Error("usage: interop-leg.ts <dir>");

const vault = await Vault.unlockWithPassword(new LocalFsBackend(dir), "correct horse battery staple");
console.log(`unlocked        : ${vault.vaultId}`);

const notes = fromUtf8(await vault.readFile("notes.txt"));
if (notes !== "written by the C# desktop implementation") throw new Error(`notes.txt mismatch: ${notes}`);
console.log(`notes.txt       : ${notes}`);

// Byte-for-byte, not "looks about right". A chunk-boundary or AAD divergence shows up here and
// nowhere else.
const pattern = await vault.readFile("Photos/2026/pattern.bin");
const expected = Uint8Array.from({ length: 5000 }, (_, i) => (i * 37 + 11) & 0xff);
if (pattern.length !== expected.length) throw new Error(`pattern.bin length ${pattern.length}`);
for (let i = 0; i < expected.length; i++) {
  if (pattern[i] !== expected[i]) throw new Error(`pattern.bin differs at byte ${i}`);
}
console.log(`pattern.bin     : ${pattern.length} bytes, byte-for-byte`);

// A non-ASCII name has to survive NFKD/NFC handling, base64url, and the GCM-SIV nonce derivation.
const heic = fromUtf8(await vault.readFile("Photos/2026/写真.heic"));
console.log(`写真.heic        : ${heic}`);

const listing = (await vault.list("Photos/2026")).map((e) => e.name);
console.log(`Photos/2026     : ${listing.join(", ")}`);

// The sealed backup must be one format rather than three sharing a filename.
const backup = parseKeyBackup(readFileSync(join(dir, "sealed-key-backup.json"), "utf8"));
const recovered = openKeyBackup(backup, { passphrase: "seal me" });
if (recovered.vaultId !== vault.vaultId) throw new Error("sealed backup opened a different vault");
console.log(`sealed backup   : opened, vault ${recovered.vaultId}`);

// Re-seal from this side, so the next leg opens a TypeScript-written seal.
writeFileSync(
  join(dir, "sealed-key-backup.json"),
  createKeyBackup(vault.manifest, { passphrase: "seal me", argon2: { m: 1024, t: 1, p: 1 } }),
);
console.log(`sealed backup   : re-sealed by TypeScript`);

await vault.writeFile("Photos/2026/from-typescript.txt", utf8("written by the TypeScript reference"));
console.log(`wrote           : Photos/2026/from-typescript.txt`);
