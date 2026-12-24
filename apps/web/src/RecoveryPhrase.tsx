/**
 * The recovery phrase: shown once, confirmed once, then gone.
 *
 * This screen is the highest-risk surface in the product. Everywhere else, a mistake
 * costs a retry; here it costs the vault, permanently, with no support ticket behind
 * it. So the flow is deliberately slower than it needs to be, and it has the page to itself:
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

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { Icon } from "./Icon.tsx";
import { Info } from "./Info.tsx";
import type { Notify } from "./Toasts.tsx";
import { save } from "./format.ts";
import type { NewPhrase } from "./protocol.ts";

export interface RecoveryPhraseProps extends NewPhrase {
  /** There was one before this, and it may be written down somewhere. */
  replaces: boolean;
  onDone: () => void;
  onNotify: Notify;
}

/** Three distinct word positions, chosen from the CSPRNG rather than from Math.random. */
function pickPositions(count: number, total: number): number[] {
  const chosen = new Set<number>();
  while (chosen.size < Math.min(count, total)) {
    const [random] = crypto.getRandomValues(new Uint32Array(1));
    chosen.add((random as number) % total);
  }
  return [...chosen].sort((a, b) => a - b);
}

export function RecoveryPhrase({ phrase, code, fingerprint, replaces, onDone, onNotify }: RecoveryPhraseProps) {
  const words = useMemo(() => phrase.split(" "), [phrase]);
  // Fixed for the life of this component: re-rolling the quiz on every keystroke
  // would let someone retry their way past it without ever knowing a word.
  const quizPositions = useMemo(() => pickPositions(3, words.length), [words.length]);

  const [stage, setStage] = useState<"covered" | "shown" | "quiz">("covered");
  const [showCode, setShowCode] = useState(false);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [checked, setChecked] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  // Each stage replaces the one before it. Without this the focus would be on a button that is gone.
  useEffect(() => {
    heading.current?.focus();
    window.scrollTo(0, 0);
  }, [stage]);

  const correct = (index: number) => (answers[index] ?? "").trim().toLowerCase() === (words[index] as string);
  const allCorrect = quizPositions.every(correct);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(phrase);
      onNotify("Copied. Clear the clipboard once you have pasted it.", "good");
    } catch {
      onNotify("The browser did not allow that. Select the words and copy them by hand.", "bad");
    }
  };

  const saveFile = () => {
    const body =
      `Obscura recovery phrase\n` +
      `Written ${new Date().toISOString().slice(0, 10)}\n` +
      `Check value: ${fingerprint}\n\n` +
      words.map((word, i) => `${String(i + 1).padStart(2, " ")}. ${word}`).join("\n") +
      `\n\nThe same as one code: ${code}\n\n` +
      `Anyone who has this can open the vault. Nobody can reset it for you.\n`;
    save(new Blob([body], { type: "text/plain" }), `obscura-recovery-${fingerprint}.txt`);
    onNotify("Saved. Move the file to another place than the vault.");
  };

  const check = (event: FormEvent) => {
    event.preventDefault();
    if (checked && allCorrect) onDone();
    else setChecked(true);
  };

  return (
    <section className="phrase">
      <h1 tabIndex={-1} ref={heading}>
        {stage === "quiz" ? "Check your copy" : replaces ? "Your new recovery phrase" : "Your recovery phrase"}
      </h1>

      {stage === "covered" && (
        <>
          <p>
            24 words that open this vault if you forget the password. Write them down on paper.
            {replaces && " The phrase from before no longer works."}
          </p>
          <p>
            They are shown this one time. Without the password and without these words, nobody can open the vault, not
            even us.
          </p>
          <div className="actions">
            <button type="button" className="primary large" onClick={() => setStage("shown")}>
              Show the phrase
            </button>
          </div>
        </>
      )}

      {stage === "shown" && (
        <>
          <div className="panel">
            <ol className="phrase-grid">
              {words.map((word, index) => (
                <li className="phrase-word" key={index}>
                  <span className="n" aria-hidden>
                    {index + 1}
                  </span>
                  <span className="word">{word}</span>
                </li>
              ))}
            </ol>

            <p className="verify">
              Check value <span className="fingerprint">{fingerprint}</span>{" "}
              <Info title="What the check value is for" label="about the check value">
                <p>
                  Type the phrase into the unlock screen later, and the same four characters appear if your copy is
                  right. They give nothing away, so write them next to the words.
                </p>
              </Info>
            </p>
            {showCode && (
              <>
                <p className="code">{code}</p>
                <p className="hint">The same key as one code, for a password manager. You need one of the two.</p>
              </>
            )}
          </div>

          <div className="actions">
            <button type="button" className="link plain" onClick={() => void copy()}>
              Copy
            </button>
            <button type="button" className="link plain" onClick={saveFile}>
              Save as a file
            </button>
            <button type="button" className="link plain" onClick={() => window.print()}>
              Print
            </button>
            <button type="button" className="link plain" onClick={() => setShowCode((current) => !current)}>
              {showCode ? "Hide the code" : "Show as one code"}
            </button>
            <button type="button" className="primary large" onClick={() => setStage("quiz")}>
              I have written it down
              <Icon name="arrow" />
            </button>
          </div>
        </>
      )}

      {stage === "quiz" && (
        <form onSubmit={check}>
          <p>Type these three words from your copy.</p>
          <div className="panel">
            <div className="phrase-grid three">
              {quizPositions.map((position) => (
                <label
                  className={`phrase-word quiz${checked && answers[position] ? (correct(position) ? " ok" : " bad") : ""}`}
                  key={position}
                >
                  <span className="n">{position + 1}</span>
                  <input
                    value={answers[position] ?? ""}
                    aria-label={`Word ${position + 1}`}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(event) => {
                      setChecked(false);
                      setAnswers((current) => ({ ...current, [position]: event.target.value }));
                    }}
                  />
                </label>
              ))}
            </div>

            <p className={checked ? (allCorrect ? "phrase-status ok" : "phrase-status bad") : "phrase-status"} role="status">
              {checked && (allCorrect ? "That is right." : "That is not what was on the screen. Compare the numbers.")}
            </p>
          </div>

          <div className="actions">
            <button
              type="button"
              className="link"
              onClick={() => {
                // Covered again: whoever is looking over the shoulder now may not have been there before.
                setChecked(false);
                setStage("covered");
              }}
            >
              Show the phrase again
            </button>
            <button
              type="submit"
              className="primary large"
              disabled={quizPositions.some((position) => !(answers[position] ?? "").trim())}
            >
              {checked && allCorrect ? "Open the vault" : "Check"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
