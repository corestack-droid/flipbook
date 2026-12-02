import type { Crease, Direction, PageSize } from "@flipbook/fold";

/**
 * How much of each half of the spread the turning leaf certainly covers.
 *
 * Fractions of a page width, measured out from the spine: `origin` on the half the leaf is lifting
 * off, `destination` on the half it is landing on. An *inner* bound — never more than the leaf
 * really covers — because the caller uses it to decide how far the book's paper and drop shadow may
 * reach on a half that has no page under the leaf, and paper reaching past the leaf is exactly the
 * pale, shadowed slab this exists to remove. See `cover.test.ts`.
 */
export interface LeafCover {
  origin: number;
  destination: number;
}

export function leafCover(state: {
  /** Turn progress, 0 at rest on the origin side, 1 landed. */
  p: number;
  /** The crease as drawn — the compensated one — or null when nothing is folded yet. */
  crease: Crease | null;
  /** A board: rigid, hinged at the spine. */
  hard: boolean;
  dir: Direction;
  size: PageSize;
}): LeafCover {
  const { p, crease, hard, dir, size } = state;

  if (hard) {
    // Square-on, a board's outer edge is `w · cos(πp)` from the spine. Perspective makes a rising
    // board look wider than that, never narrower, so this stays inside it.
    const c = Math.cos(Math.PI * p);
    return { origin: clamp01(c), destination: clamp01(-c) };
  }

  /*
   * A soft leaf is flat on the spine side of its crease and curls up beyond it, so the flat part is
   * what is certainly there — out to the crease's nearest approach to the spine, which, the crease
   * being straight, is at the top or bottom edge. Nothing is claimed on the far half: the flap lands
   * there corner first, and near the spine it may not reach every height until it has landed.
   */
  if (!crease) return { origin: 1, destination: 0 };
  if (Math.abs(crease.nx) < 1e-9) return { origin: 0, destination: 0 };
  const xAt = (y: number) => (crease.d - y * crease.ny) / crease.nx;
  const spine = dir > 0 ? 0 : size.w;
  const reach = Math.min(Math.abs(xAt(0) - spine), Math.abs(xAt(size.h) - spine));
  // A crease on the wrong side of the spine has folded the whole leaf over.
  const onPage = dir > 0 ? Math.min(xAt(0), xAt(size.h)) >= spine : Math.max(xAt(0), xAt(size.h)) <= spine;
  return { origin: onPage ? clamp01(reach / size.w) : 0, destination: 0 };
}

function clamp01(n: number): number {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}
