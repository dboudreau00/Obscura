/** A field for the 24 words, with a word on how it is going. */

import { useEffect, useId, useState } from "react";

import { vaultClient } from "./vaultClient.ts";

type Hint = { tone: "" | "ok" | "bad"; text: string };

export function PhraseField({ value, onChange, label = "Recovery phrase" }: { value: string; onChange: (value: string) => void; label?: string }) {
  const id = useId();
  const [hint, setHint] = useState<Hint>({ tone: "", text: "" });

  useEffect(() => {
    if (!value.trim()) {
      setHint({ tone: "", text: "" });
      return;
    }
    let current = true;
    // Debounced: the answer is only interesting once somebody stops typing. And it says nothing about single
    // words before all of them are there: being told at word 3 that a phrase is invalid helps nobody.
    const timer = window.setTimeout(() => {
      vaultClient()
        .phraseCheck(value)
        .then((check): Hint => {
          if (check.valid) return { tone: "ok", text: `Complete. Check value ${check.fingerprint}` };
          if (check.words < check.expected) return { tone: "", text: `${check.words} of ${check.expected} words` };
          if (check.words > check.expected) return { tone: "bad", text: `${check.words} words. A phrase has ${check.expected}.` };
          return { tone: "bad", text: check.error ?? "That is not a valid phrase." };
        })
        .then(
          (next) => current && setHint(next),
          () => {},
        );
    }, 260);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [value]);

  return (
    <>
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        className="phrase-entry"
        value={value}
        spellCheck={false}
        autoCapitalize="none"
        autoFocus
        aria-describedby={`${id}-hint`}
        onChange={(event) => onChange(event.target.value)}
      />
      <p id={`${id}-hint`} className={`phrase-status ${hint.tone}`} role="status">
        {hint.text}
      </p>
    </>
  );
}
