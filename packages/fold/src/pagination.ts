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

/**
 * Which pages are visible at a given leaf.
 *
 * `rtl` mirrors the sides and nothing else. An Arabic or Hebrew book is bound at the right
 * edge, so the cover stands alone on the *left* half and the lower-numbered page of every
 * interior spread sits on the right, next to the spine. The set of pages on screen at a
 * given leaf is identical either way — only which half each lands on changes, which is why
 * this is the one function RTL has to touch and `firstVisiblePage` below is not.
 *
 * Swapping here rather than at the call sites is deliberate: `solo` and `#centreAt` in the
 * viewer both decide what they do from which side holds a page, so mirroring the source of
 * that fact mirrors them too, and a lone RTL cover pulls to the correct side without either
 * of them knowing the setting exists.
 */
export function spreadAt(leaf: number, spread: boolean, rtl = false): Spread {
  if (!spread) return { left: -1, right: leaf };
  const near = 2 * leaf - 1;
  const far = 2 * leaf;
  // At leaf 0, `near` is -1 and this puts the cover on the left for RTL and the right for
  // LTR — which is what a closed book looks like in each, before anything is dragged.
  return rtl ? { left: far, right: near } : { left: near, right: far };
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
