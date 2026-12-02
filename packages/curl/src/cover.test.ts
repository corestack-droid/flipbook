import { ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { leafCover } from "./cover.js";

/**
 * How much of each half of the spread the turning leaf is *guaranteed* to cover, as a fraction of
 * a page width measured out from the spine.
 *
 * `book.ts` sizes the book's paper and its drop shadow from this on a spread with one side only —
 * the cover and the back page. There the half the leaf is leaving has nothing under it, and the
 * renderer draws that half transparent (the desk, plus the leaf's cast shadow). Whatever DOM paper
 * is still behind it shows through: reported with a screenshot as "a trace of page on the first
 * and last page", a pale page-shaped slab with the book's shadow round it beside a board that had
 * already swung away. The paper has to retreat with the leaf, and never be further out than the
 * leaf is, or it is visible beyond it — so this is an inner bound, not an estimate.
 */

const SIZE = { w: 600, h: 900 };
const near = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) <= eps;

describe("leafCover — a board", () => {
  /*
   * A board is rigid and turns about the spine, so seen square-on its outer edge is at
   * `w · cos(π·p)` from the spine: on its own half until it stands upright at p = ½, on the
   * other half after. The camera's perspective only ever makes a rising board look wider, so the
   * orthographic edge is inside the real one — which is the side an inner bound has to err on.
   */
  for (const [p, origin, destination] of [
    [0, 1, 0],
    [0.25, Math.SQRT1_2, 0],
    [0.5, 0, 0],
    [0.75, 0, Math.SQRT1_2],
    [1, 0, 1],
  ] as const) {
    it(`covers ${origin.toFixed(3)} of its own half and ${destination.toFixed(3)} of the other at p = ${p}`, () => {
      const cover = leafCover({ p, crease: null, hard: true, dir: 1, size: SIZE });
      ok(near(cover.origin, origin, 1e-12), `origin ${cover.origin}`);
      ok(near(cover.destination, destination, 1e-12), `destination ${cover.destination}`);
    });
  }

  it("is the same either way round", () => {
    const back = leafCover({ p: 0.3, crease: null, hard: true, dir: -1, size: SIZE });
    const fore = leafCover({ p: 0.3, crease: null, hard: true, dir: 1, size: SIZE });
    strictEqual(back.origin, fore.origin);
    strictEqual(back.destination, fore.destination);
  });
});

describe("leafCover — a curling leaf", () => {
  /*
   * A soft leaf lies flat on the spine side of its crease and curls up beyond it, so the flat part
   * is what is certainly covered, and the crease's nearest approach to the spine is how far that
   * reaches all the way up the page. The crease is the line `x·nx + y·ny = d` in the leaf's own
   * coordinates, flat where `x·nx + y·ny < d` (the side holding the spine — see `compensate`).
   */
  it("covers its own half up to a straight crease", () => {
    // Forward: the spine is x = 0. A vertical crease at x = 360 leaves 0.6 of the page flat.
    const cover = leafCover({ p: 0.2, crease: { nx: 1, ny: 0, d: 360 }, hard: false, dir: 1, size: SIZE });
    ok(near(cover.origin, 0.6), `origin ${cover.origin}`);
  });

  it("covers only as far as a slanted crease's nearest approach to the spine", () => {
    // Through (480, 0) and (300, 900): the flat part is 0.8 of the page wide at the top and
    // 0.5 at the bottom, so only 0.5 is covered at every height.
    const nx = 900;
    const ny = 180;
    const d = 480 * nx;
    const len = Math.hypot(nx, ny);
    const crease = { nx: nx / len, ny: ny / len, d: d / len };
    const cover = leafCover({ p: 0.3, crease, hard: false, dir: 1, size: SIZE });
    ok(near(cover.origin, 0.5), `origin ${cover.origin}`);
  });

  it("measures from the spine on the other side for a backward turn", () => {
    // Backward: the spine is x = w = 600 and the normal points away from it. A vertical crease
    // at x = 180 leaves 600 − 180 = 420 flat, 0.7 of the page.
    const cover = leafCover({ p: 0.2, crease: { nx: -1, ny: 0, d: -180 }, hard: false, dir: -1, size: SIZE });
    ok(near(cover.origin, 0.7), `origin ${cover.origin}`);
  });

  it("claims none of the other half, where its flap may not reach the spine at every height", () => {
    const cover = leafCover({ p: 0.8, crease: { nx: 1, ny: 0, d: 30 }, hard: false, dir: 1, size: SIZE });
    strictEqual(cover.destination, 0);
  });

  it("is clamped to the page", () => {
    const past = leafCover({ p: 0.01, crease: { nx: 1, ny: 0, d: 900 }, hard: false, dir: 1, size: SIZE });
    strictEqual(past.origin, 1);
    const gone = leafCover({ p: 0.9, crease: { nx: 1, ny: 0, d: -50 }, hard: false, dir: 1, size: SIZE });
    strictEqual(gone.origin, 0);
  });

  it("covers the whole of its own half before any crease exists", () => {
    const cover = leafCover({ p: 0, crease: null, hard: false, dir: 1, size: SIZE });
    strictEqual(cover.origin, 1);
    strictEqual(cover.destination, 0);
  });
});
