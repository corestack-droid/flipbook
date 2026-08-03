/**
 * Deciding how many book pages a PDF actually contains.
 *
 * Most PDFs hold one page per page. Print-ready documents often do not: a magazine or
 * lookbook exported for print holds *spreads* — one PDF page carrying the left and
 * right leaves of the open book side by side, with a single narrow page for the cover.
 *
 * Shown one-PDF-page-per-leaf, such a document is wrong in a way that is hard to
 * mistake for anything else: the whole spread is squeezed into one half of the book,
 * and the design's own gutter runs down the middle of a leaf instead of down the fold.
 * So a spread has to be cut in two, which is what this plans.
 *
 * The hard part is telling a spread apart from a landscape document. A spread of two
 * 0.89-ratio leaves is 1.78 wide; so is a 16:9 slide. Aspect ratio alone cannot decide
 * it, and guessing wrong is destructive in both directions — cutting a slide deck in
 * half, or leaving a lookbook squashed.
 *
 * The signal that does decide it is the document's own inconsistency. A print export
 * has a cover that is *one* leaf and interiors that are *two*, so its pages come in two
 * widths, one twice the other, at the same height. A slide deck is all one size. That
 * comparison is evidence from the file rather than a guess about intent.
 */

export type Half = "left" | "right" | null;

export interface Slot {
  /** The PDF page this leaf is taken from. */
  pdf: number;
  /** Which half of it, or the whole page when it is a leaf already. */
  half: Half;
}

export interface Size {
  width: number;
  height: number;
}

export interface Plan {
  /** One entry per page of the finished book. */
  slots: Slot[];
  /**
   * Where each PDF page landed, for remapping links and the outline.
   *
   * A jump to a PDF page that became two leaves arrives at the left one, which is what
   * somebody following "see page 12" means.
   */
  from: number[];
  /** Whether any page was cut. */
  split: boolean;
}

/**
 * Wide enough that it could be two leaves rather than one landscape page.
 *
 * Low on purpose. A4 spreads — the commonest print export there is — are only 1.414
 * wide, so a stricter gate here would miss exactly the documents this is for. It can
 * afford to be generous because it does not decide anything on its own: the
 * double-width and equal-height comparisons below are what actually rule.
 */
const WIDE = 1.3;
/** Narrow enough to be a single leaf. */
const LEAF = 1.2;
/** How far from exactly-double a width may be and still count as two of them. */
const TOLERANCE = 0.1;

const aspect = (s: Size) => (s.height > 0 ? s.width / s.height : 1);
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};
const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(a, b) * TOLERANCE;

export function planPages(sizes: Size[]): Plan {
  const wide = sizes.filter((s) => aspect(s) >= WIDE);
  const leaves = sizes.filter((s) => aspect(s) <= LEAF);

  /*
   * Both kinds have to be present. Without a single-leaf page there is nothing to
   * compare against, and every page being wide is the ordinary description of a
   * landscape document — which must be left alone.
   */
  const splittable =
    wide.length > 0 &&
    leaves.length > 0 &&
    close(median(wide.map((s) => s.width)), median(leaves.map((s) => s.width)) * 2) &&
    close(median(wide.map((s) => s.height)), median(leaves.map((s) => s.height)));

  const slots: Slot[] = [];
  const from: number[] = [];

  sizes.forEach((size, pdf) => {
    from[pdf] = slots.length;
    if (splittable && aspect(size) >= WIDE) {
      slots.push({ pdf, half: "left" }, { pdf, half: "right" });
    } else {
      slots.push({ pdf, half: null });
    }
  });

  return { slots, from, split: splittable };
}

/**
 * The part of a page a slot covers, in page points.
 *
 * Returned in MuPDF's bounds form so the coordinate normaliser can be pointed at a half
 * exactly as it is pointed at a whole page — which is what makes the text and link
 * positions inside a half come out right without any arithmetic here.
 */
export function halfBounds(
  bounds: [number, number, number, number],
  half: Half,
): [number, number, number, number] {
  if (!half) return bounds;
  const [x0, y0, x1, y1] = bounds;
  const middle = x0 + (x1 - x0) / 2;
  return half === "left" ? [x0, y0, middle, y1] : [middle, y0, x1, y1];
}
