/**
 * The Google-free Android build contains no Google code. The claim is checkable, so it is checked:
 * a dependency moved to the wrong configuration would bring the libraries back without a word.
 *
 * An APK is a ZIP. Its class names sit in the .dex files, which this reads straight from the archive.
 */
import { globSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const NEEDLES = ["Lcom/google/android/gms", "Landroidx/credentials"];

function* dexFiles(zip) {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a ZIP archive");
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error("damaged ZIP directory");
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    if (name.endsWith(".dex")) {
      const local = zip.readUInt32LE(at + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const body = zip.subarray(start, start + size);
      yield { name, bytes: method === 0 ? body : inflateRawSync(body) };
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
}

const apks = globSync("android/app/build/outputs/apk/foss/*/*.apk", { cwd: repo });
if (apks.length === 0) throw new Error("no foss APK found: build :app:assembleFossDebug first");

let found = 0;
for (const apk of apks) {
  let dex = 0;
  for (const { name, bytes } of dexFiles(readFileSync(join(repo, apk)))) {
    dex++;
    for (const needle of NEEDLES) {
      if (bytes.includes(needle)) {
        console.error(`${apk}: ${name} contains ${needle}`);
        found++;
      }
    }
  }
  if (dex === 0) throw new Error(`${apk} contains no code at all`);
  console.log(`${apk}: ${dex} dex file(s) searched`);
}
process.exit(found === 0 ? 0 : 1);
