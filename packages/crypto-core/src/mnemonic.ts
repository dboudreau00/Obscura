/**
 * Recovery phrase — 24 words carrying the vault's 256-bit recovery secret.
 *
 * This is a *rendering*, not a new key type. The bytes it encodes are exactly the
 * `recoverySecret` that {@link createRecoveryWrap} already produces, so a phrase and the
 * Crockford recovery code are two ways of writing down the same thing, and either opens the vault.
 * Nothing in the vault format changes to support it.
 *
 * The encoding is BIP-39 (English, 24 words, 256 bits of entropy plus an 8-bit SHA-256 checksum).
 * A bespoke scheme would have been no harder to write, but a standard one means the phrase can be
 * transcribed by anyone who has ever handled a seed phrase, checked with an offline tool the user
 * already trusts, and stored on the steel plates people already buy for this. Compatibility is
 * asserted against `@scure/bip39` in the tests rather than claimed here.
 *
 * ## Why a phrase at all
 *
 * The Crockford code (`4H7QK-2M9XR-…`) is 52 characters of base32. It is correct, and people
 * transcribe it wrongly: `0`/`O` and `1`/`I` are the obvious traps, but the real one is that a
 * character-level typo produces no signal until the day it is needed. Words fail loudly — a
 * misspelling is not in the list, and a swapped pair fails the checksum. That is the entire
 * argument for it.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { ObscuraError } from "./errors.ts";
import { concat, toHex, utf8 } from "./encoding.ts";
import { RECOVERY_WORDLIST, RECOVERY_WORD_INDEX } from "./wordlist.ts";

export { RECOVERY_WORDLIST } from "./wordlist.ts";

/** Bytes of entropy in a recovery phrase — one master recovery secret. */
export const PHRASE_ENTROPY_BYTES = 32;
/** Words in a phrase: (256 entropy bits + 8 checksum bits) / 11 bits per word. */
export const PHRASE_WORD_COUNT = 24;
/** Shortest abbreviation accepted for a word. The list guarantees 4 letters are unambiguous. */
const MIN_PREFIX = 4;

export interface PhraseWordProblem {
  /** Zero-based position in the phrase as typed. */
  index: number;
  word: string;
  /** The closest real word, when there is exactly one obvious candidate. */
  suggestion?: string;
}

/** A phrase that did not decode, with enough detail for the UI to point at the offending word. */
export class PhraseError extends ObscuraError {
  readonly problems: PhraseWordProblem[];
  readonly reason: "length" | "word" | "checksum";

  constructor(message: string, reason: "length" | "word" | "checksum", problems: PhraseWordProblem[] = []) {
    super(message);
    this.reason = reason;
    this.problems = problems;
  }
}

/**
 * Normalise a phrase for comparison and lookup.
 *
 * NFKD before lowercasing, because a phrase pasted out of a PDF or a password manager can carry
 * composed characters and non-breaking spaces; and every kind of whitespace collapses, because
 * people paste phrases out of numbered lists with line breaks in them.
 */
export function normalizePhrase(phrase: string): string {
  return phrase
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .trim();
}

/** Split a phrase into its words. Digits and punctuation from numbered lists are discarded. */
export function phraseWords(phrase: string): string[] {
  const normalized = normalizePhrase(phrase);
  return normalized ? normalized.split(" ") : [];
}

/**
 * Resolve one typed token to a wordlist index.
 *
 * Exact matches win outright. Only then are abbreviations considered, and only at four letters or
 * more, because shorter prefixes are ambiguous: `act` is a word in its own right *and* the start of
 * `action`, `actor`, `actress`, and `actual`.
 */
export function resolveWord(token: string): number | null {
  const exact = RECOVERY_WORD_INDEX.get(token);
  if (exact !== undefined) return exact;
  if (token.length < MIN_PREFIX) return null;

  let found = -1;
  for (const [index, word] of RECOVERY_WORDLIST.entries()) {
    if (!word.startsWith(token)) continue;
    if (found >= 0) return null;
    found = index;
  }
  return found >= 0 ? found : null;
}

/**
 * The single most likely word a user meant.
 *
 * Restricted to one edit — an insertion, a deletion, or a substitution — and only offered when
 * exactly one candidate is that close. Offering a list of five guesses for a secret nobody can
 * reset is worse than offering none: it invites picking the wrong one.
 */
function suggestWord(token: string): string | undefined {
  let candidate: string | undefined;
  for (const word of RECOVERY_WORDLIST) {
    if (Math.abs(word.length - token.length) > 1) continue;
    if (!withinOneEdit(token, word)) continue;
    if (candidate) return undefined;
    candidate = word;
  }
  return candidate;
}

function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long.length - short.length > 1) return false;

  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (short.length === long.length) i++;
    j++;
  }
  return edits + (long.length - j) + (short.length - i) <= 1;
}

function checksumByte(entropy: Uint8Array): number {
  return sha256(entropy)[0] as number;
}

/** 32 bytes of recovery secret → the 24 words that encode it. */
export function secretToPhrase(secret: Uint8Array): string {
  if (secret.length !== PHRASE_ENTROPY_BYTES) {
    throw new ObscuraError(`a recovery phrase encodes exactly ${PHRASE_ENTROPY_BYTES} bytes`);
  }

  // Entropy followed by the checksum byte, read 11 bits at a time. A bit-accumulator rather than a
  // BigInt: this runs on a phone, and the arithmetic here never exceeds 19 bits.
  const bytes = new Uint8Array(PHRASE_ENTROPY_BYTES + 1);
  bytes.set(secret);
  bytes[PHRASE_ENTROPY_BYTES] = checksumByte(secret);

  const words: string[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 11) {
      words.push(RECOVERY_WORDLIST[(acc >>> (bits - 11)) & 0x7ff] as string);
      bits -= 11;
    }
  }
  return words.join(" ");
}

/**
 * The 24 words → 32 bytes of recovery secret.
 *
 * Throws {@link PhraseError} carrying the position of each unrecognised word, so the UI can mark
 * the box that is wrong instead of rejecting the whole phrase.
 */
export function phraseToSecret(phrase: string): Uint8Array {
  const tokens = phraseWords(phrase);
  if (tokens.length !== PHRASE_WORD_COUNT) {
    throw new PhraseError(
      `a recovery phrase is ${PHRASE_WORD_COUNT} words; this one has ${tokens.length}`,
      "length",
    );
  }

  const indices: number[] = [];
  const problems: PhraseWordProblem[] = [];
  for (const [index, token] of tokens.entries()) {
    const resolved = resolveWord(token);
    if (resolved === null) {
      problems.push({ index, word: token, suggestion: suggestWord(token) });
      continue;
    }
    indices.push(resolved);
  }
  if (problems.length > 0) {
    const list = problems.map((p) => `#${p.index + 1} "${p.word}"`).join(", ");
    throw new PhraseError(`not a recovery word: ${list}`, "word", problems);
  }

  const bytes = new Uint8Array(PHRASE_ENTROPY_BYTES + 1);
  let acc = 0;
  let bits = 0;
  let out = 0;
  for (const value of indices) {
    acc = (acc << 11) | value;
    bits += 11;
    while (bits >= 8) {
      bytes[out++] = (acc >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }

  const secret = bytes.slice(0, PHRASE_ENTROPY_BYTES);
  if (bytes[PHRASE_ENTROPY_BYTES] !== checksumByte(secret)) {
    // Every single-word and adjacent-swap error lands here with probability 255/256. The message
    // says "a word is wrong or out of order" rather than "invalid", because that is the actionable
    // fact: the words are all real, so the mistake is which ones or in what order.
    secret.fill(0);
    throw new PhraseError(
      "The words are all real, but the phrase does not check out. One is wrong or out of order.",
      "checksum",
    );
  }
  return secret;
}

/** True if the phrase decodes cleanly. For live validation while typing. */
export function isValidPhrase(phrase: string): boolean {
  try {
    phraseToSecret(phrase).fill(0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A short, non-secret check value for a phrase.
 *
 * Two bytes of a domain-separated hash: enough for someone to compare what they wrote on paper
 * against what the app shows and catch a transcription error, far too little to attack a 256-bit
 * secret with. It is derived through a hash so the fingerprint reveals no bit of the secret
 * itself.
 */
export function phraseFingerprint(secret: Uint8Array): string {
  return toHex(sha256(concat(utf8("obscura/v1/phrase-fingerprint"), secret)).slice(0, 2)).toUpperCase();
}

/** Generate a fresh phrase and the secret it encodes. The caller wraps the secret. */
export function generatePhrase(randomBytes: (length: number) => Uint8Array): {
  phrase: string;
  secret: Uint8Array;
} {
  const secret = randomBytes(PHRASE_ENTROPY_BYTES);
  return { phrase: secretToPhrase(secret), secret };
}

/**
 * Pick word positions to quiz the user on, deterministically from a seed they cannot predict.
 *
 * Confirming a phrase by asking for the whole thing back trains people to copy-paste it, which
 * defeats the point; asking for three positions proves it was actually written down somewhere.
 */
export function confirmationPositions(
  count: number,
  randomBytes: (length: number) => Uint8Array,
): number[] {
  const wanted = Math.min(Math.max(count, 0), PHRASE_WORD_COUNT);
  const chosen = new Set<number>();
  // Redraw rather than cycling a fixed buffer: a fixed buffer that happens to contain only
  // duplicate positions would spin forever, and "unlikely" is not a termination argument.
  while (chosen.size < wanted) {
    for (const byte of randomBytes(16)) {
      chosen.add(byte % PHRASE_WORD_COUNT);
      if (chosen.size === wanted) break;
    }
  }
  return [...chosen].sort((a, b) => a - b);
}
