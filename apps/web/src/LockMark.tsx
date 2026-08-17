/**
 * The Obscura mark: a padlock whose mechanism actually moves.
 *
 * The animation is not decoration bolted onto a logo — the parts correspond to the
 * app's state, and they move the way the real parts would:
 *
 * - the **shackle** swings on the pivot at its right leg, as a padlock does, rather
 *   than levitating;
 * - the **dial** turns while a key is being derived and comes to rest past the gate
 *   when it opens;
 * - the **driver pins** sit proud when locked, hunt while Argon2 is grinding, and
 *   drop clear at the shear line when the vault opens.
 *
 * That mapping is the point. Argon2id at 64 MiB takes a real second or two on a
 * laptop and longer on a phone, and a spinner during that time says only "wait";
 * a lock visibly working through its pins says *what* is being waited on. The
 * `denied` state exists for the same reason — a failed unlock should look like a
 * lock refusing to open, not like a form validation error.
 *
 * All of the motion lives in styles.css keyed off `data-state`, so a state change is
 * one attribute and the transitions interrupt each other cleanly.
 */

export type LockState = "locked" | "working" | "unlocked" | "denied";

export interface LockMarkProps {
  state?: LockState;
  size?: number;
  /** Element id prefix. Several marks on one page must not share gradient ids. */
  idPrefix?: string;
  title?: string;
  className?: string;
}

/** Twelve ticks around the dial, drawn once. */
const TICKS = Array.from({ length: 12 }, (_, i) => {
  const angle = (i * Math.PI) / 6;
  const inner = i % 3 === 0 ? 10.5 : 12.5;
  const outer = 15;
  return {
    x1: 60 + Math.sin(angle) * inner,
    y1: 80 - Math.cos(angle) * inner,
    x2: 60 + Math.sin(angle) * outer,
    y2: 80 - Math.cos(angle) * outer,
  };
});

export function LockMark({
  state = "locked",
  size = 48,
  idPrefix = "lm",
  title,
  className,
}: LockMarkProps) {
  const metal = `${idPrefix}-metal`;
  const body = `${idPrefix}-body`;

  return (
    <svg
      className={className ? `lockmark ${className}` : "lockmark"}
      data-state={state}
      width={size}
      height={size * (124 / 120)}
      viewBox="0 0 120 124"
      role={title ? "img" : "presentation"}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <defs>
        {/* Brushed metal: two highlights and a shadow, so the shackle reads round. */}
        <linearGradient id={metal} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#f7dfa0" />
          <stop offset="34%" stopColor="#e3b23c" />
          <stop offset="62%" stopColor="#8a641a" />
          <stop offset="100%" stopColor="#e3b23c" />
        </linearGradient>
        <linearGradient id={body} x1="0" y1="0" x2="0.4" y2="1">
          <stop offset="0%" stopColor="#241d0e" />
          <stop offset="45%" stopColor="#161208" />
          <stop offset="100%" stopColor="#0d0b06" />
        </linearGradient>
      </defs>

      {/* Behind everything, so an open lock glows through the body's edges. */}
      <ellipse className="lm-glow" cx="60" cy="82" rx="34" ry="26" />

      {/* Shackle. Drawn before the body so the body's top edge hides where the legs
          enter it — otherwise the open state shows the legs floating free.

          The gradient paints are set here rather than in the stylesheet. Gradient ids are prefixed
          per instance so several marks on one page cannot collide, which means a CSS rule saying
          `stroke: url(#lm-metal)` is correct only for the one instance using the default prefix —
          every other one silently painted nothing, and the masthead lock rendered with no shackle
          and a hollow body until this was found by looking at it. */}
      <path className="lm-shackle" stroke={`url(#${metal})`} d="M38 58 V44 a22 22 0 0 1 44 0 V58" />

      <rect className="lm-body" fill={`url(#${body})`} x="24" y="54" width="72" height="56" rx="15" />

      <circle className="lm-dial" cx="60" cy="80" r="17.5" />

      <g className="lm-ticks">
        {TICKS.map((tick, i) => (
          <line key={i} x1={tick.x1} y1={tick.y1} x2={tick.x2} y2={tick.y2} />
        ))}
      </g>

      {/* The index mark on the dial — without it a rotating ring of ticks has no
          readable position, and the whole point is that it comes to rest somewhere. */}
      <g className="lm-notch">
        <path d="M60 62.5 l3.4 5.6 h-6.8 z" />
      </g>

      {/* Driver pins, above the shear line. Three, because three is legible at 24px. */}
      {/* Driver pins, in the gap between the dial and the bottom of the case: the dial ends at
          y=97.5 and the body at y=110, so a 6-unit pin at y=100 still has room to drop 4 without
          crossing the rim. At 9 units they overhung the body and read as drips rather than pins.

          Explicit p1/p2/p3 rather than :nth-of-type — the body is also a <rect>, so type-counting
          would silently shift every stagger delay by one. */}
      <rect className="lm-pin p1" x="47" y="100" width="4" height="6" rx="2" />
      <rect className="lm-pin p2" x="58" y="100" width="4" height="6" rx="2" />
      <rect className="lm-pin p3" x="69" y="100" width="4" height="6" rx="2" />
    </svg>
  );
}
