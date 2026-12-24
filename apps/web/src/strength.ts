/**
 * Passphrase strength, as typing feedback.
 *
 * The colour travels red → amber → gold as the score climbs, which is the point: the bar has to *move*
 * while you type or it is decoration.
 *
 * **This measures surface characteristics, not guessability.** It counts length, case mixing,
 * digits, symbols and distinct characters — none of which know that `Pa$$w0rd1!` is in every
 * cracking dictionary ever assembled. A real estimate needs a dictionary and a token model
 * (zxcvbn's approach), and this deliberately is not that: shipping one would mean a 400 KB
 * dictionary in a bundle whose whole pitch is that you can audit it.
 *
 * So the labels describe the *shape* of what you typed and stop short of a promise. Nothing here
 * gates anything — a weak score never blocks an unlock, because the vault's actual defence is
 * Argon2id at 64 MiB, and a meter that refused passwords would only teach people to append "1!".
 */

export interface Strength {
  /** 0–100. */
  score: number;
  label: string;
  color: string;
}

/** Bright enough for the number, which is written in it: 6:1 on a panel. */
const RED = [240, 113, 104];
const AMBER = [224, 138, 43];
const GOLD = [227, 178, 60];

function mix(a: number[], b: number[], t: number): string {
  const c = a.map((v, i) => Math.round(v + ((b[i] as number) - v) * t));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

export function strengthColor(score: number): string {
  if (score <= 0) return "rgb(156 146 126 / 50%)";
  if (score < 55) return mix(RED, AMBER, score / 55);
  return mix(AMBER, GOLD, Math.min((score - 55) / 45, 1));
}

export function measureStrength(value: string): Strength {
  if (!value) return { score: 0, label: "Nothing typed yet", color: strengthColor(0) };

  let score = Math.min(value.length * 5, 45);
  if (/[a-z]/.test(value) && /[A-Z]/.test(value)) score += 12;
  if (/\d/.test(value)) score += 12;
  if (/[^\w\s]/.test(value)) score += 16;
  if (/\s/.test(value)) score += 8;
  if (new Set(value).size > 10) score += 7;
  if (/^[a-z]+$/.test(value)) score -= 10;

  score = Math.max(4, Math.min(score, 100));

  // Phrased as observations rather than verdicts. "Formidable" would be a claim this function is
  // in no position to make about a string it has only counted characters in.
  const label =
    score < 25
      ? "Very short"
      : score < 45
        ? "Short. Length helps most"
        : score < 65
          ? "Mixed characters"
          : score < 85
            ? "Long and varied"
            : "Long, varied, unusual";

  return { score, label, color: strengthColor(score) };
}
