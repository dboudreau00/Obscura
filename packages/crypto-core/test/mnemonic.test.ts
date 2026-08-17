import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

// The reference implementation, used only here. It is a devDependency: the shipped library must not
// grow a runtime dependency for a feature it can implement in eighty lines.
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

import {
  PHRASE_ENTROPY_BYTES,
  PHRASE_WORD_COUNT,
  PhraseError,
  confirmationPositions,
  createRecoveryWrap,
  deriveKekFromRecovery,
  fromHex,
  generatePhrase,
  isValidPhrase,
  MasterKey,
  normalizePhrase,
  phraseFingerprint,
  phraseToSecret,
  randomBytes,
  resolveWord,
  secretToPhrase,
  toHex,
  unlockWithRecovery,
  RECOVERY_WORDLIST,
} from "../src/index.ts";

const vectors = JSON.parse(readFileSync(new URL("../vectors/mnemonic.json", import.meta.url), "utf8"));

/** `assert.throws` returns nothing, and these tests need the error's contents. */
function phraseErrorFrom(phrase: string): PhraseError {
  try {
    phraseToSecret(phrase);
  } catch (error) {
    assert.ok(error instanceof PhraseError, `expected a PhraseError, got ${String(error)}`);
    return error;
  }
  throw new assert.AssertionError({ message: `expected "${phrase}" to be rejected` });
}

describe("recovery phrase", () => {
  it("round-trips every vector", () => {
    for (const entry of vectors.cases) {
      const secret = fromHex(entry.secretHex);
      assert.equal(secretToPhrase(secret), entry.phrase, entry.secretHex);
      assert.equal(toHex(phraseToSecret(entry.phrase)), entry.secretHex);
      assert.equal(phraseFingerprint(secret), entry.fingerprint);
    }
  });

  it("has 24 words carrying 32 bytes", () => {
    const { phrase, secret } = generatePhrase(randomBytes);
    assert.equal(phrase.split(" ").length, PHRASE_WORD_COUNT);
    assert.equal(secret.length, PHRASE_ENTROPY_BYTES);
  });

  it("matches the reference BIP-39 implementation", () => {
    // The point of this test: if our bit-packing is subtly wrong, everything above still passes —
    // our encoder and our decoder would simply be wrong together. Only an independent
    // implementation catches that, and it is the difference between "self-consistent" and "correct".
    for (let i = 0; i < 200; i++) {
      const secret = randomBytes(PHRASE_ENTROPY_BYTES);
      const ours = secretToPhrase(secret);
      assert.equal(ours, entropyToMnemonic(secret, wordlist));
      assert.deepEqual(phraseToSecret(ours), mnemonicToEntropy(ours, wordlist));
      assert.ok(validateMnemonic(ours, wordlist));
    }
  });

  it("uses the canonical wordlist", () => {
    assert.equal(RECOVERY_WORDLIST.length, 2048);
    assert.deepEqual([...RECOVERY_WORDLIST], [...wordlist]);
  });

  it("accepts every tolerated spelling in the vectors", () => {
    for (const entry of vectors.tolerated) {
      assert.equal(toHex(phraseToSecret(entry.input)), entry.secretHex, entry.name);
    }
  });

  it("rejects every invalid phrase in the vectors, for the stated reason", () => {
    for (const entry of vectors.rejected) {
      assert.throws(
        () => phraseToSecret(entry.input),
        (error: unknown) => error instanceof PhraseError && error.reason === entry.reason,
        entry.name,
      );
    }
  });

  it("names the words it could not read", () => {
    const words = secretToPhrase(fromHex("bb".repeat(32))).split(" ");
    words[3] = "zzzz";
    words[9] = "obscura";
    assert.deepEqual(
      phraseErrorFrom(words.join(" ")).problems.map((problem) => problem.index),
      [3, 9],
    );
  });

  it("suggests the intended word for a single-letter slip", () => {
    const cases = [
      ["abandonn", "abandon"],
      ["abndon", "abandon"],
      ["zebrq", "zebra"],
    ];
    for (const [typo, expected] of cases) {
      const words = secretToPhrase(fromHex("00".repeat(32))).split(" ");
      words[5] = typo as string;
      assert.equal(phraseErrorFrom(words.join(" ")).problems[0]?.suggestion, expected, typo);
    }
  });

  it("does not guess when the typo is ambiguous", () => {
    const words = secretToPhrase(fromHex("00".repeat(32))).split(" ");
    // "cat" is one edit from "cart", "cash", "cost", "chat", "car"… — several candidates, so the
    // right answer is to say nothing rather than to pick one.
    words[5] = "cat";
    assert.equal(phraseErrorFrom(words.join(" ")).problems[0]?.suggestion, undefined);
  });

  it("resolves four-letter abbreviations but not ambiguous ones", () => {
    assert.equal(resolveWord("aban"), RECOVERY_WORDLIST.indexOf("abandon"));
    assert.equal(resolveWord("acti"), RECOVERY_WORDLIST.indexOf("action"));
    // "act" is itself a word AND the start of action/actor/actress/actual. Exact match must win.
    assert.equal(resolveWord("act"), RECOVERY_WORDLIST.indexOf("act"));
    assert.equal(resolveWord("ac"), null);
    assert.equal(resolveWord("acto"), RECOVERY_WORDLIST.indexOf("actor"));
    assert.equal(resolveWord("nope"), null);
  });

  it("normalises the ways a phrase gets pasted", () => {
    const canonical = "abandon ability able";
    assert.equal(normalizePhrase("  Abandon ABILITY\r\n able  "), canonical);
    assert.equal(normalizePhrase("1. abandon\n2. ability\n3. able"), canonical);
    assert.equal(normalizePhrase("abandon—ability—able"), canonical);
  });

  it("catches a swapped pair", () => {
    // Not guaranteed by construction: an 8-bit checksum lets one swap in 256 through. Over a run of
    // phrases it must catch essentially all of them, which is what makes the phrase safer to
    // transcribe than the base32 code.
    let caught = 0;
    const total = 200;
    for (let i = 0; i < total; i++) {
      const words = secretToPhrase(randomBytes(PHRASE_ENTROPY_BYTES)).split(" ");
      const at = i % (PHRASE_WORD_COUNT - 1);
      [words[at], words[at + 1]] = [words[at + 1] as string, words[at] as string];
      if (!isValidPhrase(words.join(" "))) caught++;
    }
    assert.ok(caught >= total - 5, `only caught ${caught}/${total} swaps`);
  });

  it("opens a real vault wrap", () => {
    // The end of the chain that matters: phrase → secret → KEK → master key.
    const masterKey = MasterKey.generate();
    const vaultId = "vlt_phrase_test";
    const { wrap, recoverySecret } = createRecoveryWrap(masterKey, vaultId);
    const phrase = secretToPhrase(recoverySecret);

    const reopened = unlockWithRecovery(wrap, vaultId, phraseToSecret(phrase));
    assert.deepEqual(reopened.raw, masterKey.raw);
  });

  it("derives the recovery KEK the vectors record", () => {
    const salt = fromHex("aa".repeat(32));
    for (const entry of vectors.cases) {
      const secret = phraseToSecret(entry.phrase);
      assert.equal(toHex(deriveKekFromRecovery(secret, salt)), entry.recoveryKekHex);
    }
  });

  it("picks distinct confirmation positions", () => {
    for (let i = 0; i < 50; i++) {
      const positions = confirmationPositions(3, randomBytes);
      assert.equal(positions.length, 3);
      assert.equal(new Set(positions).size, 3);
      assert.ok(positions.every((p) => p >= 0 && p < PHRASE_WORD_COUNT));
      assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
    }
    // Asking for more than the phrase holds returns the whole phrase rather than looping forever.
    assert.equal(confirmationPositions(100, randomBytes).length, PHRASE_WORD_COUNT);
  });

  it("refuses to encode anything that is not 32 bytes", () => {
    assert.throws(() => secretToPhrase(new Uint8Array(16)));
    assert.throws(() => secretToPhrase(new Uint8Array(33)));
  });
});
