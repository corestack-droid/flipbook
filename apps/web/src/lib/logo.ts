/**
 * Looking at a logo before accepting it.
 *
 * This exists because of a real one that got through: a 288x96 image that was pure
 * white from corner to corner, no artwork in it at all. It uploaded happily, and the
 * reader's dark header then showed a white slab where a brand should be. Nothing in
 * the pipeline was wrong — it faithfully processed a blank rectangle.
 *
 * The other half of the problem is quieter. Most logo files people have carry a baked
 * white background rather than transparency, because that is what a designer exports
 * for a document. Those are worth accepting — they are what the customer has — but
 * they will read as a block on a dark bar, and it is better to say so at the moment of
 * upload than to let somebody discover it in their published book.
 *
 * Kept apart from the route so it can be tested without a server, a file, or sharp:
 * it takes decoded pixels and answers questions about them.
 */

/** Below this alpha a pixel is background, not ink. */
const INK_ALPHA = 24;
/**
 * How much transparency counts as "meant to be transparent".
 *
 * A couple of percent is anti-aliasing on the outside edge of an opaque rectangle.
 * More than that and somebody exported a logo intending it to sit on any colour.
 */
const TRANSPARENT_ENOUGH = 0.02;
/**
 * The lightness range, out of 255, below which there is nothing to look at.
 *
 * Generous on purpose. A logo that is one flat colour plus anti-aliasing still spans
 * far more than this, and the case being caught is a rectangle of a single colour.
 */
const FLAT_RANGE = 12;

export interface LogoLook {
  /** Pixels solid enough to count as artwork. */
  ink: number;
  /** How much of the image is see-through. */
  transparent: number;
  /** Lightest and darkest ink, 0–255. */
  range: number;
  /** Effectively opaque: it will cover whatever it is placed on. */
  opaque: boolean;
}

export function inspectLogo(rgba: Uint8Array | Buffer, pixels: number): LogoLook {
  let ink = 0;
  let lightest = -1;
  let darkest = 256;

  for (let i = 0; i < pixels * 4; i += 4) {
    if (rgba[i + 3] < INK_ALPHA) continue;
    ink++;
    // Rec. 601 luma, which is close enough for "is there any contrast here".
    const luma = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
    if (luma > lightest) lightest = luma;
    if (luma < darkest) darkest = luma;
  }

  const transparent = pixels === 0 ? 0 : (pixels - ink) / pixels;
  return {
    ink,
    transparent,
    range: ink === 0 ? 0 : lightest - darkest,
    opaque: transparent < TRANSPARENT_ENOUGH,
  };
}

/**
 * Why this image cannot be a logo, or null if it can.
 *
 * Only refuses what is certainly a mistake. A single-colour logo is perfectly normal
 * when it has transparency — a white wordmark for a dark background is exactly that,
 * and the shape carries it. The same single colour filling the whole rectangle is not
 * a logo, it is a swatch.
 */
export function logoProblem(look: LogoLook): string | null {
  if (look.ink === 0) {
    return "That image is completely transparent, so there would be nothing to show.";
  }
  if (look.opaque && look.range < FLAT_RANGE) {
    return "That image is a single flat colour with no artwork in it. If you exported a logo with a transparent background, check that the transparency survived the export.";
  }
  return null;
}

/**
 * What is worth mentioning about an acceptable logo.
 *
 * Phrased as an observation and a suggestion rather than a problem, because it is not
 * one — plenty of brands only have a logo on a white plate, and that has to keep
 * working.
 */
export function logoNote(look: LogoLook): string | null {
  if (!look.opaque) return null;
  return "This logo has a solid background, so it will show as a block on the reader's dark bar. A PNG with a transparent background sits directly on it.";
}
