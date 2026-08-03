/**
 * The palettes, from the Solenne design system.
 *
 * Every surface in the viewer draws from these tokens and nothing else, so a
 * book can be re-themed by swapping one name. Paper is never pure white and ink
 * is never pure black — that warmth is what stops a screen flipbook reading as
 * a slideshow of JPEGs.
 *
 * The one thing that is *not* low-contrast is the stage. A book only looks like
 * an object when the room around it is darker than the page: on a light desk a
 * white page has no edge, no shadow to cast, and nothing to be lit against, and
 * the whole thing flattens into a beige rectangle on a slightly paler beige
 * rectangle. So every palette — including the pale ones — hangs its pages in a
 * dark room, tinted to match, with a pool of light behind them.
 */

export type PaletteName = "trust" | "paper" | "bone" | "blush" | "ash" | "noir";

export interface PaletteTokens {
  /** The dark room the book hangs in. Always the darkest token. */
  stage: string;
  /** The pool of light on the stage, behind the book. */
  glow: string;
  /**
   * The canvas the light screens sit on.
   *
   * Darker than paper by enough to see. It was `#E9E6DF` until the light
   * screens were reviewed at size: desk, warm and paper sat within about 5%
   * lightness, so a paper card on a warm band had no visible edge.
   */
  desk: string;
  /** The page itself. */
  paper: string;
  /** Primary text. */
  ink: string;
  /** Secondary text — labels, counters. */
  muted: string;
  /** Body text that is not primary. */
  soft: string;
  /** Hairline borders. */
  rule: string;
  /** Even fainter dividers. */
  hair: string;
  /** The one saturated colour. Used sparingly and always on purpose. */
  accent: string;
}

export const PALETTES: Record<PaletteName, PaletteTokens> = {
  /**
   * Next Step navy and teal — the product's own brand, and the default for a
   * new book.
   *
   * The other five are left exactly as they were. A palette is saved into a
   * book's manifest, so editing one changes how documents people have already
   * made and shared look; adding one changes only what a new book starts as.
   */
  trust: {
    // The room is neutral, the brand is not.
    //
    // A navy stage under a navy chrome put the whole viewer in one hue, and the
    // book read as part of the interface rather than an object sitting in a room.
    // Charcoal is a room; it lets the page's own colour be the only colour that
    // matters. The pool of light stays — that is what the page is lit against.
    stage: "#1C1C1E",
    glow: "#34343A",
    desk: "#F8FAFC",
    paper: "#FFFFFF",
    ink: "#0A2540",
    muted: "#64748B",
    soft: "#334155",
    rule: "#E2E8F0",
    hair: "#F1F5F9",
    accent: "#00A884",
  },
  paper: {
    stage: "#17150F",
    glow: "#322E25",
    desk: "#DFDBD1",
    paper: "#FBFAF7",
    ink: "#1C1A17",
    muted: "#8C857A",
    soft: "#5C564D",
    rule: "#DDD8CE",
    hair: "#EAE6DE",
    accent: "#8A7365",
  },
  bone: {
    stage: "#16160F",
    glow: "#312F25",
    desk: "#E6E4DA",
    paper: "#F7F4EC",
    ink: "#2A2724",
    muted: "#8A8676",
    soft: "#5A5749",
    rule: "#D8D3C4",
    hair: "#E7E3D7",
    accent: "#6E7358",
  },
  blush: {
    stage: "#1B1211",
    glow: "#352B27",
    desk: "#EDE4E0",
    paper: "#FBF6F3",
    ink: "#2A211E",
    muted: "#9A8880",
    soft: "#63534E",
    rule: "#E2D3CC",
    hair: "#EFE4DE",
    accent: "#A9736A",
  },
  ash: {
    stage: "#0F1417",
    glow: "#2A2E31",
    desk: "#E4E7E8",
    paper: "#F8F9F9",
    ink: "#1B1F22",
    muted: "#7F8B90",
    soft: "#4C575C",
    rule: "#D3D9DB",
    hair: "#E6EAEB",
    accent: "#5E7480",
  },
  noir: {
    stage: "#0A0A09",
    glow: "#26221B",
    desk: "#141312",
    paper: "#1E1D1A",
    ink: "#EDE9E1",
    muted: "#8E877B",
    soft: "#B6AFA2",
    rule: "#38352F",
    hair: "#2B2924",
    accent: "#B99A6B",
  },
};

export type TypePairName = "garamond" | "bodoni" | "lora";

export interface TypePair {
  /** Carries page content and headings. */
  display: string;
  /** Carries every letterspaced small-cap label and all chrome. */
  ui: string;
}

export const TYPE_PAIRS: Record<TypePairName, TypePair> = {
  garamond: {
    display: 'var(--fb-font-garamond, "EB Garamond"), Georgia, serif',
    ui: '"Helvetica Neue", Helvetica, Arial, sans-serif',
  },
  bodoni: {
    display: 'var(--fb-font-bodoni, "Bodoni Moda"), Didot, Georgia, serif',
    ui: 'var(--fb-font-archivo, Archivo), Helvetica, Arial, sans-serif',
  },
  lora: {
    display: 'var(--fb-font-lora, Lora), Georgia, serif',
    ui: 'var(--fb-font-jost, Jost), Helvetica, Arial, sans-serif',
  },
};

/** Emit a palette as CSS custom properties. */
export function paletteVars(
  name: PaletteName,
  accentOverride?: string | null,
): Record<string, string> {
  const tokens = PALETTES[name] ?? PALETTES.paper;
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(tokens)) {
    vars[`--fb-${key}`] = value;
  }
  if (accentOverride) vars["--fb-accent"] = accentOverride;
  return vars;
}
