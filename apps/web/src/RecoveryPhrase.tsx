/**
 * The recovery phrase: shown once, confirmed once, then gone.
 *
 * This screen is the highest-risk surface in the product. Everywhere else, a mistake
 * costs a retry; here it costs the vault, permanently, with no support ticket behind
 * it. So the flow is deliberately slower than it needs to be:
 *
 * - the words start **covered**. Screen shares, shoulders, and the screenshot someone
 *   takes "to save it for later" are the realistic threats, and a phrase that is
 *   visible by default has already lost to all three;
 * - the user is **quizzed on three positions** before continuing. Not for ceremony —
 *   it is the only evidence available that the phrase left the screen. A checkbox
 *   saying "I saved it" is a checkbox;
 * - the fingerprint gives them a way to check a transcription later without the app.
 *
 * The escape hatch matters too: the same 32 bytes are also available as the short
 * base32 code, for people who would rather paste one string into a password manager
 * than write out 24 words. Refusing that would just push them to photograph the
 * phrase, which is worse.
 */

import { useMemo, useState } from "react";

import { Info } from "./Info.tsx";
import { LockMark } from "./LockMark.tsx";

export interface RecoveryPhraseProps {
  phrase: string;
  /** The same secret in Crockford base32, for anyone who prefers a single string. */
  code: string;
  /** Computed in the worker — the main thread never reconstructs the secret to derive it. */
  fingerprint: string;
  /** Copy tweak: a rotated phrase replaces one that may already be written down. */
  rotated?: boolean;
  onDone: () => void;
  onNotify: (message: string, tone?: "good" | "bad") => void;
}

/** Three distinct word positions, chosen from the CSPRNG rather than from Math.random. */
function pickPositions(count: number, total: number): number[] {
  const chosen = new Set<number>();
  while (chosen.size < Math.min(count, total)) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      chosen.add(byte % total);
      if (chosen.size === Math.min(count, total)) break;
    }
  }
  return [...chosen].sort((a, b) => a - b);
}

export function RecoveryPhrase({
  phrase,
  code,
  fingerprint,
  rotated,
  onDone,
  onNotify,
}: RecoveryPhraseProps) {
  const words = useMemo(() => phrase.split(" "), [phrase]);
  // Fixed for the life of this component: re-rolling the quiz on every keystroke
  // would let someone retry their way past it without ever knowing a word.
  const quizPositions = useMemo(() => pickPositions(3, words.length), [words.length]);

  const [revealed, setRevealed] = useState(false);
  const [stage, setStage] = useState<"show" | "confirm">("show");
  const [showCode, setShowCode] = useState(false);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [checked, setChecked] = useState(false);

  const correct = (index: number) =>
    (answers[index] ?? "").trim().toLowerCase() === (words[index] as string);
  const allCorrect = quizPositions.every(correct);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(phrase);
      onNotify("Phrase copied. Clear your clipboard when you are done.", "good");
    } catch {
      onNotify("The browser refused clipboard access — select the words and copy manually.", "bad");
    }
  };

  const download = () => {
    const body =
      `Obscura recovery phrase\n` +
      `Written ${new Date().toISOString().slice(0, 10)}\n` +
      `Check value: ${fingerprint}\n\n` +
      words.map((word, i) => `${String(i + 1).padStart(2, " ")}. ${word}`).join("\n") +
      `\n\nShort form: ${code}\n\n` +
      `Anyone holding this can open the vault. Nobody can reset it for you.\n`;
    const url = URL.createObjectURL(new Blob([body], { type: "text/plain" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `obscura-recovery-${fingerprint || "phrase"}.txt`;
    anchor.click();
    URL.revokeObjectURL(url);
    onNotify("Saved. A file on the same disk as the vault is not a backup — move it.", "bad");
  };

  return (
    <section className="panel accent rise">
      <h2>
        <LockMark state="unlocked" size={18} idPrefix="rp" />
        {rotated ? "New recovery phrase" : "Your recovery phrase"}
        <Info title="Why 24 words?" label="about the recovery phrase">
          <p>
            The phrase carries <strong>256 bits of randomness</strong> — the same secret as the short
            code below it, written in a form you can copy onto paper without misreading it. Words
            fail loudly: a misspelling is not in the list, and a swapped pair fails the built-in
            checksum. A mistyped character in a base32 code fails silently, on the day you need it.
          </p>
          <p>
            It is the standard BIP-39 English wordlist, so any offline tool that handles seed
            phrases can read it back. Obscura is not required to recover it.
          </p>
        </Info>
      </h2>

      {rotated ? (
        <p className="hint" style={{ marginTop: 0 }}>
          The previous phrase stopped working the moment this one appeared. Replace whatever you
          wrote down before.
        </p>
      ) : (
        <p className="hint" style={{ marginTop: 0 }}>
          Shown once. It is not stored anywhere and cannot be shown again.
        </p>
      )}

      {stage === "show" ? (
        <>
          {!revealed ? (
            <div className="empty">
              <LockMark state="locked" size={54} idPrefix="rp2" />
              <strong>Ready when you are</strong>
              <p>
                Make sure nobody is watching your screen and you are not sharing it. The words appear
                once.
              </p>
              <button onClick={() => setRevealed(true)}>Reveal the phrase</button>
            </div>
          ) : (
            <>
              <div className="phrase-grid stagger">
                {words.map((word, index) => (
                  <div className="phrase-word" key={index}>
                    <span className="n">{index + 1}</span>
                    {word}
                  </div>
                ))}
              </div>

              <div className="row">
                <button className="ghost" onClick={() => void copy()}>
                  Copy
                </button>
                <button className="ghost" onClick={download}>
                  Save as a file
                </button>
                <button className="ghost" onClick={() => window.print()}>
                  Print
                </button>
                <button className="ghost" onClick={() => setShowCode((current) => !current)}>
                  {showCode ? "Hide short form" : "Short form instead"}
                </button>
                <span className="spacer" style={{ flex: 1 }} />
                <button onClick={() => setStage("confirm")}>I have written it down</button>
              </div>

              {showCode && (
                <>
                  <p className="code">{code}</p>
                  <p className="hint">
                    The same secret in base32. Either one opens the vault — you do not need both.
                  </p>
                </>
              )}

              <div className="notice">
                <span className="mark">✦</span>
                <div>
                  Check value <span className="fingerprint">{fingerprint}</span>
                  <Info title="What the check value is for" label="about the check value">
                    <p>
                      Two bytes of a hash of the phrase. Type the phrase back in later and Obscura
                      shows the same four characters — so you can verify a transcription without
                      unlocking anything, and without the vault being anywhere near you.
                    </p>
                    <p>
                      It reveals nothing useful: 16 bits of a hash cannot be worked backwards into a
                      256-bit secret. Write it at the top of the page, not next to the words.
                    </p>
                  </Info>
                </div>
              </div>
            </>
          )}
        </>
      ) : (
        <>
          <p style={{ marginTop: 0 }}>
            Three of them, to check the words actually left the screen.
          </p>
          <div className="phrase-grid">
            {quizPositions.map((position) => (
              <label
                className={
                  !checked || !answers[position]
                    ? "phrase-word quiz"
                    : correct(position)
                      ? "phrase-word quiz ok"
                      : "phrase-word quiz bad"
                }
                key={position}
              >
                <span className="n">{position + 1}</span>
                <input
                  value={answers[position] ?? ""}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="word"
                  onChange={(event) => {
                    setChecked(false);
                    setAnswers((current) => ({ ...current, [position]: event.target.value }));
                  }}
                />
              </label>
            ))}
          </div>

          <div className={allCorrect && checked ? "phrase-status ok" : "phrase-status"}>
            {checked && !allCorrect
              ? "That is not what was on screen. Check your copy against the numbers."
              : allCorrect && checked
                ? "Matches."
                : " "}
          </div>

          <div className="row">
            <button className="ghost" onClick={() => setStage("show")}>
              Show it again
            </button>
            <span style={{ flex: 1 }} />
            {!(checked && allCorrect) ? (
              <button
                onClick={() => {
                  setChecked(true);
                  if (!allCorrect) onNotify("Those words do not match. Nothing has been lost — check your copy.", "bad");
                }}
                disabled={quizPositions.some((position) => !(answers[position] ?? "").trim())}
              >
                Check
              </button>
            ) : (
              <button onClick={onDone}>Done — take me to the vault</button>
            )}
          </div>

          <div className="notice bad">
            <span className="mark">!</span>
            <div>
              If you lose your password <em>and</em> this phrase, the files are gone. Not
              &ldquo;contact support&rdquo; gone — unreadable, by you, by us, by Google, by anyone.
              <Info title="Why nobody can reset it" label="about unrecoverable loss">
                <p>
                  Your files are encrypted with a key that exists only on your devices, wrapped
                  under your password and this phrase. The server holds accounts and opaque blobs;
                  Google holds ciphertext with meaningless names. Neither ever sees a key.
                </p>
                <p>
                  That is the property you are here for. A reset button would mean somebody else
                  could open your vault, and no wording on this page would change that.
                </p>
              </Info>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
