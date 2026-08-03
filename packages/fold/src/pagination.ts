/**
 * Leaf ↔ page mapping.
 *
 * A "leaf" is a physical sheet position, not a page. In spread mode leaf `k`
 * shows pages `2k-1` on the left and `2k` on the right, so leaf 0 is the cover
 * standing alone — which is how a real book opens, and why the arithmetic is
 * off-centre enough to get wrong.
 */

export interface Spread {
  /** 0-based page index, or -1 when nothing sits on that side. */
  left: number;
  right: number;
}

/**
 * The largest reachable leaf.
 *
 * Spread mode: the last valid leaf is the largest `k` whose *left* page still
 * exists, `floor(n/2)`. `ceil(n/2)` overshoots onto a spread with no real page
 * at all — the viewer then reports "16 / 15" and strands the fold mid-turn.
 *
 * For an even page count the final leaf carries the last page on the left and
 * nothing on the right, which is correct: the back cover stands alone, exactly
 * as the front cover does at leaf 0.
 */
export function maxLeaf(pageCount: number, spread: boolean): number {
  if (pageCount <= 0) return 0;
  return spread ? Math.floor(pageCount / 2) : pageCount - 1;
}

/** Which pages are visible at a given leaf. */
export function spreadAt(leaf: number, spread: boolean): Spread {
  return spread
    ? { left: 2 * leaf - 1, right: 2 * leaf }
    : { left: -1, right: leaf };
}

/** The leaf that brings a page into view. */
export function leafForPage(
  pageIndex: number,
  pageCount: number,
  spread: boolean,
): number {
  const leaf = spread ? Math.floor((pageIndex + 1) / 2) : pageIndex;
  return Math.min(Math.max(leaf, 0), maxLeaf(pageCount, spread));
}

/** The leftmost page on screen — what the page indicator counts from. */
export function firstVisiblePage(leaf: number, spread: boolean): number {
  return spread ? Math.max(0, 2 * leaf - 1) : leaf;
}
