/**
 * The Quire mark and wordmark.
 *
 * One implementation, because the mark has real rules that are easy to get wrong
 * piecemeal — and it appears in the nav, on the shelf, on the sign-in screen, on
 * the lock screen, in the favicon and inside the OG card:
 *
 * - **On navy the mark drops its border.** A navy outline on a navy ground is a
 *   line nobody can see, and keeping it makes the white square look inset.
 * - **On teal the fold flips to navy**, or the teal corner vanishes into the
 *   background it is supposed to sit on.
 * - **At 16px it inverts** — navy fill, white Q, no border. A 1.5px border plus a
 *   rounded corner plus a letterform is more detail than a favicon can hold.
 *
 * Geometry is proportional so any size is correct: the fold is 0.365 of the box,
 * the Q is 0.515, and the radius snaps to the brand's 28/16/12/10/7/5 scale rather
 * than being interpolated.
 *
 * Inline styles rather than classes, deliberately: this also renders inside
 * `next/og`, which has no stylesheet.
 */

export type LogoVariant = "light" | "onNavy" | "onTeal" | "favicon";

const NAVY = "#0a2540";
const TEAL = "#00a884";
const WHITE = "#ffffff";

/** The brand's radius scale. Snapped, not interpolated. */
function radiusFor(size: number): number {
  if (size >= 120) return 28;
  if (size >= 56) return 16;
  if (size >= 44) return 12;
  if (size >= 32) return 10;
  if (size >= 20) return 7;
  return 5;
}

interface Skin {
  fill: string;
  letter: string;
  fold: string;
  /** Absent, not undefined — see the note where it is spread. */
  border?: string;
}

function skinFor(variant: LogoVariant): Skin {
  switch (variant) {
    case "onNavy":
      return { fill: WHITE, letter: NAVY, fold: TEAL };
    case "onTeal":
      return { fill: WHITE, letter: NAVY, fold: NAVY };
    case "favicon":
      return { fill: NAVY, letter: WHITE, fold: TEAL };
    default:
      return { fill: WHITE, letter: NAVY, fold: TEAL, border: `1.5px solid ${NAVY}` };
  }
}

export function Mark({
  size = 38,
  variant = "light",
}: {
  size?: number;
  variant?: LogoVariant;
}) {
  const skin = skinFor(variant);
  const fold = Math.round(size * 0.365);
  const letter = Math.round(size * 0.515);

  return (
    <span
      style={{
        position: "relative",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        width: size,
        height: size,
        background: skin.fill,
        // Spread rather than `border: skin.border`. This component also renders
        // through Satori, which parses the border value as a string and fails the
        // whole render on an explicit `undefined` — it broke the build once.
        ...(skin.border ? { border: skin.border } : {}),
        borderRadius: radiusFor(size),
      }}
    >
      {/*
        The turned corner, as a polygon rather than the zero-box border trick.
        The trick needs `overflow: hidden` to stay inside the rounded corner, and
        an exactly-fitting triangle needs no clipping at all — which is also what
        makes this render identically in `next/og`.
      */}
      <svg
        width={fold}
        height={fold}
        viewBox={`0 0 ${fold} ${fold}`}
        style={{ position: "absolute", top: 0, right: 0 }}
        aria-hidden="true"
      >
        <polygon points={`0,0 ${fold},0 ${fold},${fold}`} fill={skin.fold} />
      </svg>
      <span
        style={{
          display: "flex",
          fontFamily: "Sora, system-ui, sans-serif",
          fontSize: letter,
          fontWeight: 800,
          letterSpacing: "-0.04em",
          lineHeight: 1,
          color: skin.letter,
          // The Q's tail sits below the baseline, so optical centring needs a
          // nudge that a flexbox cannot work out on its own.
          marginTop: Math.round(size * 0.03),
        }}
      >
        Q
      </span>
    </span>
  );
}

/** `Qui` in ink, `re` in accent — except on teal, where the split would vanish. */
export function Wordmark({
  size = 21,
  variant = "light",
}: {
  size?: number;
  variant?: LogoVariant;
}) {
  const ink = variant === "onNavy" || variant === "onTeal" ? WHITE : NAVY;
  const accent = variant === "onTeal" ? WHITE : TEAL;

  return (
    <span
      style={{
        display: "flex",
        fontFamily: "Sora, system-ui, sans-serif",
        fontSize: size,
        fontWeight: 800,
        // Tighter above 24px, matching the brand sheet.
        letterSpacing: size >= 24 ? "-0.03em" : "-0.025em",
        lineHeight: 1,
        color: ink,
      }}
    >
      Qui<span style={{ color: accent }}>re</span>
    </span>
  );
}

/** Mark and wordmark together, at the nav's proportions. */
export function Logo({
  size = 38,
  variant = "light",
  wordmark,
}: {
  size?: number;
  variant?: LogoVariant;
  /** Wordmark size; omit to scale it from the mark. */
  wordmark?: number;
}) {
  return (
    <span style={{ display: "flex", alignItems: "center", gap: Math.round(size * 0.34) }}>
      <Mark size={size} variant={variant} />
      <Wordmark size={wordmark ?? Math.round(size * 0.55)} variant={variant} />
    </span>
  );
}
