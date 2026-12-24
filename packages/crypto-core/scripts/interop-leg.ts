/**
 * The TypeScript leg of the live three-way interop check.
 *
 * Vectors prove each implementation reproduces the reference's output. They cannot prove the
 * reverse — that what *this* implementation writes is readable elsewhere — because every fixture
 * came from the reference. So this runs the other way, on one real folder on a real disk:
 *
 *   C#          --emit-interop   creates the vault, writes files, trashes one, seals a key backup
 *   TypeScript  (this script)    reads all of it, writes, trashes one, re-seals, changes the password
 *   Kotlin      --interop        the same with what both of them left
 *   C#          --read-interop   reads everything back
 *
 * After the first leg, whoever runs them copies one object to the name a sync tool gives a conflict,
 * `… (1).obs`. No client can read that name, and none of them may stumble over it.
 *
 * Usage: node scripts/interop-leg.ts <dir>
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LocalFsBackend } from "../src/backends/local.ts";
import { fromUtf8, utf8 } from "../src/encoding.ts";
import { UnlockError } from "../src/errors.ts";
import { createKeyBackup, openKeyBackup, parseKeyBackup } from "../src/exporter.ts";
import { listTrash, moveToTrash, restoreFromTrash } from "../src/trash.ts";
import { Vault } from "../src/vault.ts";

const dir = process.argv[2];
if (!dir) throw new Error("usage: interop-leg.ts <dir>");

/** The first thing that is not as agreed ends the leg: the ones after it build on this one. */
function check(what: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  console.log(`  PASS  ${what}`);
}

const FAST = { m: 1024, t: 1, p: 1 };
const FIRST_PASSWORD = "correct horse battery staple";
/** Changes under NFKC, so a client that leaves that out cannot open the vault after this leg. */
const NEXT_PASSWORD = "caf² ½ 1234";

const backend = new LocalFsBackend(dir);
const vault = await Vault.unlockWithPassword(backend, FIRST_PASSWORD);
console.log(`unlocked ${vault.vaultId}`);

const textOf = async (path: string) => fromUtf8(await vault.readFile(path));
check("notes.txt", await textOf("notes.txt"), "written by the C# desktop implementation");
// A non-ASCII name has to survive NFKD/NFC handling, base64url, and the GCM-SIV nonce derivation.
check("Photos/2026/写真.heic", await textOf("Photos/2026/写真.heic"), "unicode filename, unicode content — 日本語");

// Byte-for-byte, not "looks about right". A chunk-boundary or AAD divergence shows up here and
// nowhere else.
const pattern = await vault.readFile("Photos/2026/pattern.bin");
check("Photos/2026/pattern.bin, length", pattern.length, 5000);
check("Photos/2026/pattern.bin, first wrong byte", pattern.findIndex((byte, i) => byte !== ((i * 37 + 11) & 0xff)), -1);

let read = 0;
let wrong = 0;
await vault.readStream("Big/stream.bin", (chunk) => {
  for (const byte of chunk) if (byte !== ((read++ * 31 + 7) & 0xff)) wrong++;
});
check("Big/stream.bin, streamed: bytes and wrong ones", [read, wrong], [3_000_000, 0]);

/** Stored names that nobody can read, in every folder, the trash included. */
async function unreadable(folder = ""): Promise<string[]> {
  const listing = await vault.listDetailed(folder);
  const found = [...listing.unreadable];
  for (const { kind, name } of listing.entries) {
    if (kind === "directory") found.push(...(await unreadable(folder ? `${folder}/${name}` : name)));
  }
  return found;
}
const conflicts = await unreadable();
check("entries that cannot be read", conflicts.length, 1);
check("the one that cannot is the conflict copy", conflicts.every((name) => / \(1\)\.obs$/.test(name)), true);

const trashed = await listTrash(vault);
check("the trash holds what C# put there", trashed.map((entry) => entry.originalPath), ["Trash me/csharp.txt"]);
for (const { id } of trashed) check("restored from the trash", await restoreFromTrash(vault, id), "Trash me/csharp.txt");
check("Trash me/csharp.txt", await textOf("Trash me/csharp.txt"), "trashed by csharp");

await vault.writeFile("Photos/2026/from-typescript.txt", utf8("written by the TypeScript reference"));
check("the second file called clash.txt", await vault.writeFile("clash.txt", utf8("two"), "rename"), "clash (2).txt");
check("the first one", await textOf("clash.txt"), "one");
await vault.writeFile("Trash me/typescript.txt", utf8("trashed by typescript"));
await moveToTrash(vault, "Trash me/typescript.txt");

// The sealed backup must be one format rather than three sharing a filename. Sealed again from this side,
// so that the next leg opens one that TypeScript wrote.
const backupFile = join(dir, "sealed-key-backup.json");
const recovered = openKeyBackup(parseKeyBackup(readFileSync(backupFile, "utf8")), { passphrase: "seal me" });
check("the sealed key backup is of this vault", recovered.vaultId, vault.vaultId);
writeFileSync(backupFile, createKeyBackup(vault.manifest, { passphrase: "seal me", argon2: FAST }));

await vault.changePassword(FIRST_PASSWORD, NEXT_PASSWORD, { params: FAST });
(await Vault.unlockWithPassword(backend, NEXT_PASSWORD)).lock();
const refused = await Vault.unlockWithPassword(backend, FIRST_PASSWORD).then(
  () => false,
  (error: unknown) => error instanceof UnlockError,
);
check("the first password no longer opens it", refused, true);
console.log("  PASS  wrote, trashed, re-sealed and replaced the first way in");
