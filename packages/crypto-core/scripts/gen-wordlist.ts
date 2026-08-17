/**
 * Generate the recovery-phrase wordlist for both implementations from one source.
 *
 * Two implementations of a 2048-word table is two chances to typo a word, and a single wrong word
 * means a phrase written down on the phone will not open the vault in the browser — with no error
 * message that points at the cause. So the list is *generated*, never hand-edited, and both outputs
 * carry the SHA-256 of the list so a drift is detectable by inspection.
 *
 * The source is the BIP-39 English wordlist as shipped by `@scure/bip39` (a devDependency; the
 * runtime code has no dependency on it). Its integrity is pinned here by hash: the canonical list
 * has been distributed with this digest since 2013 and is checked on every run.
 *
 *   node --experimental-strip-types scripts/gen-wordlist.ts
 */

import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// eslint-disable-next-line import/no-extraneous-dependencies -- devDependency, build-time only
import { wordlist } from "@scure/bip39/wordlists/english.js";

/** SHA-256 of the canonical BIP-39 English wordlist, one word per line, trailing newline. */
const CANONICAL_SHA256 = "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const androidRoot = resolve(root, "../../android/core-crypto/src/main/kotlin/dev/obscura/crypto");

if (wordlist.length !== 2048) {
  throw new Error(`expected 2048 words, got ${wordlist.length}`);
}

const digest = createHash("sha256").update(`${wordlist.join("\n")}\n`).digest("hex");
if (digest !== CANONICAL_SHA256) {
  throw new Error(
    `wordlist digest ${digest} does not match the canonical BIP-39 English list.\n` +
      "Refusing to generate: a substituted list would silently break every phrase ever written down.",
  );
}

const prefixes = new Map<string, string>();
for (const [index, word] of wordlist.entries()) {
  if (!/^[a-z]{3,8}$/.test(word)) throw new Error(`word ${index} is not plain lowercase: ${word}`);
  if (index > 0 && word <= (wordlist[index - 1] as string)) {
    throw new Error(`wordlist is not strictly sorted at ${index}: ${word}`);
  }
  // The four-letter-prefix property is what lets phrase entry accept an abbreviation, and it is
  // asserted rather than assumed — a list that quietly lost it would make two different words
  // interchangeable at unlock time.
  const prefix = word.slice(0, 4);
  const clash = prefixes.get(prefix);
  if (clash) throw new Error(`"${word}" and "${clash}" share the prefix "${prefix}"`);
  prefixes.set(prefix, word);
}

const banner = (_lang: "ts" | "kt" | "cs") => `/**
 * GENERATED FILE — DO NOT EDIT.
 *
 * Produced by packages/crypto-core/scripts/gen-wordlist.ts from the BIP-39 English wordlist.
 * SHA-256 (one word per line, trailing newline): ${CANONICAL_SHA256}
 *
 * The first four letters of every word are unique, which is why a phrase survives being written
 * down in a hurry: "abandon" and "aband" resolve to the same entry.
 */`;

// ── TypeScript ────────────────────────────────────────────────────────────────
// Emitted as one space-joined string rather than 2048 array literals: it is a fifth of the bytes
// in the bundle and parses faster, and the split cost is a single pass at module load.
const tsLines: string[] = [];
let line = "";
for (const word of wordlist) {
  if (line.length + word.length + 1 > 96) {
    tsLines.push(line);
    line = "";
  }
  line += (line ? " " : "") + word;
}
if (line) tsLines.push(line);

const tsBody = tsLines.map((chunk) => `  "${chunk}"`).join(" +\n  \" \" +\n");

writeFileSync(
  resolve(root, "src/wordlist.ts"),
  `${banner("ts")}

/** The 2048 recovery-phrase words, in index order. */
export const RECOVERY_WORDLIST: readonly string[] = (
${tsBody}
).split(" ");

/** Word → index, built once. Lookup during phrase entry must not be a 2048-element scan per word. */
export const RECOVERY_WORD_INDEX: ReadonlyMap<string, number> = new Map(
  RECOVERY_WORDLIST.map((word, index) => [word, index]),
);
`,
);

// ── Kotlin ────────────────────────────────────────────────────────────────────
// A single string constant, split at class-init. 2048 words is ~13 KB, well inside the 64 KB
// constant-pool entry limit; an array literal of 2048 elements would instead blow the 64 KB
// *method* bytecode limit on <clinit>, which is a genuinely confusing compile error to hit.
const ktChunks: string[] = [];
let ktLine = "";
for (const word of wordlist) {
  if (ktLine.length + word.length + 1 > 96) {
    ktChunks.push(ktLine);
    ktLine = "";
  }
  ktLine += (ktLine ? " " : "") + word;
}
if (ktLine) ktChunks.push(ktLine);

writeFileSync(
  resolve(androidRoot, "RecoveryWordlist.kt"),
  `package dev.obscura.crypto

${banner("kt")}
internal object RecoveryWordlist {
    /** SHA-256 of the source list, for the record. */
    const val SOURCE_SHA256 = "${CANONICAL_SHA256}"

    private const val WORDS =
${ktChunks.map((chunk) => `        "${chunk}"`).join(" +\n        \" \" +\n")}

    val words: List<String> = WORDS.split(" ")

    val index: Map<String, Int> = HashMap<String, Int>(4096).apply {
        words.forEachIndexed { i, w -> put(w, i) }
    }
}
`,
);

// ── C# ────────────────────────────────────────────────────────────────────────
const desktopRoot = resolve(root, "../../desktop/Obscura.Core");
writeFileSync(
  resolve(desktopRoot, "Wordlist.cs"),
  `namespace Obscura.Core;

${banner("cs")}
internal static class Wordlist
{
    /// <summary>SHA-256 of the source list, for the record.</summary>
    public const string SourceSha256 = "${CANONICAL_SHA256}";

    private const string Packed =
${ktChunks.map((chunk) => `        "${chunk}"`).join(" +\n        \" \" +\n")};

    public static readonly IReadOnlyList<string> Words = Packed.Split(' ');

    public static readonly IReadOnlyDictionary<string, int> Index =
        Words.Select((word, index) => (word, index)).ToDictionary(pair => pair.word, pair => pair.index);
}
`,
);

console.log(`wordlist ok — 2048 words, sha256 ${digest}`);
console.log("wrote packages/crypto-core/src/wordlist.ts");
console.log("wrote android/core-crypto/.../RecoveryWordlist.kt");
console.log("wrote desktop/Obscura.Core/Wordlist.cs");
