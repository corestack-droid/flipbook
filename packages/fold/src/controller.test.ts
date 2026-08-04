import assert from "node:assert/strict";
import test from "node:test";
import { FoldController } from "./controller.js";

/**
 * Where a corner is.
 *
 * `grabs` is public because two features depend on the same answer: the fold
 * takes a press only at a corner, and the viewer's double-click-to-zoom has to
 * stay out of that zone or one gesture means two things. A drift between them
 * would show up as a page that both turns and magnifies, so the boundary is
 * worth pinning down.
 */

const SIZE = { w: 640, h: 900 };

function controller(leaf = 2, leaves = 10) {
  return new FoldController({
    size: SIZE,
    leafCount: () => leaves,
    currentLeaf: () => leaf,
    onTurn: () => {},
    onCommit: () => {},
  });
}

// Spread mode: two pages wide, so the outer corners are at x=0 and x=1280.
const SPREAD = SIZE.w * 2;

test("the four outer corners are grabbable", () => {
  const fold = controller();
  for (const [x, y, name] of [
    [SPREAD, 0, "top-right"],
    [SPREAD, SIZE.h, "bottom-right"],
    [0, 0, "top-left"],
    [0, SIZE.h, "bottom-left"],
  ] as const) {
    assert.equal(fold.grabs({ x, y }, SPREAD), true, name);
  }
});

test("the middle of a page is not a corner", () => {
  const fold = controller();
  // Where body text and links live. This is the case that made the gesture feel
  // wrong before corners existed — a press anywhere turned the page.
  assert.equal(fold.grabs({ x: SPREAD * 0.75, y: SIZE.h / 2 }, SPREAD), false);
  assert.equal(fold.grabs({ x: SPREAD / 2, y: SIZE.h / 2 }, SPREAD), false);
});

test("mid-height along the outer edge grabs", () => {
  const fold = controller();
  /*
   * This asserted the opposite until it was checked against the thing it was imitating.
   * Heyzine turns from the middle of its outer edge as readily as from a corner — driven
   * directly and confirmed — and refuses only the middle of the page. Corners alone meant
   * a 110px target on every page, and a grab that misses reads as the drag being broken.
   */
  assert.equal(fold.grabs({ x: SPREAD, y: SIZE.h / 2 }, SPREAD), true);
  assert.equal(fold.grabs({ x: 0, y: SIZE.h / 2 }, SPREAD), true);
});

test("the edge band is narrow, and the page beyond it is still free", () => {
  const fold = controller();
  // A few pixels in from the edge still grabs; a hand's width in does not, because
  // that is where the words are.
  assert.equal(fold.grabs({ x: SPREAD - 40, y: SIZE.h / 2 }, SPREAD), true);
  assert.equal(fold.grabs({ x: SPREAD - 60, y: SIZE.h / 2 }, SPREAD), false);
  assert.equal(fold.grabs({ x: 40, y: SIZE.h / 2 }, SPREAD), true);
  assert.equal(fold.grabs({ x: 60, y: SIZE.h / 2 }, SPREAD), false);
});

test("an edge grab is accepted along the whole height", () => {
  // The gesture path touches the animation clock — `pointerDown` cancels a frame and an
  // unmoved release taps through to a turn — and node has neither. Stubbed rather than
  // avoided, so the test exercises the real entry points.
  globalThis.cancelAnimationFrame ??= (() => {}) as typeof cancelAnimationFrame;
  globalThis.requestAnimationFrame ??= ((): number => 0) as unknown as typeof requestAnimationFrame;
  const fold = controller();
  // Anywhere down the edge, not just beside the corners — which is the point of the
  // band. Which corner it pivots on is a rendering question, checked in a browser.
  for (const fraction of [0.2, 0.4, 0.6, 0.8]) {
    const took = fold.pointerDown({ x: SPREAD, y: SIZE.h * fraction }, SPREAD, 0);
    assert.equal(took, true, `at ${fraction} of the height`);
    fold.pointerUp();
  }
});

test("the grab zone is radial, and bounded", () => {
  const fold = controller();
  const c = { x: SPREAD, y: SIZE.h }; // bottom-right

  // Straight in along the edge, either axis: inside at 100px, outside at 130.
  assert.equal(fold.grabs({ x: c.x - 100, y: c.y }, SPREAD), true);
  assert.equal(fold.grabs({ x: c.x - 130, y: c.y }, SPREAD), false);
  assert.equal(fold.grabs({ x: c.x, y: c.y - 100 }, SPREAD), true);
  // Straight up the outer edge is a different question now: past the corner's radius
  // the edge band takes over, and that is deliberate. The radial bound is still what
  // governs a press moving *inward*, away from the edge.
  assert.equal(fold.grabs({ x: c.x, y: c.y - 130 }, SPREAD), true);
  assert.equal(fold.grabs({ x: c.x - 60, y: c.y - 130 }, SPREAD), false);

  // Radial, not a square: 80px on *both* axes is 113px away, and therefore out —
  // which is the whole point of measuring distance rather than a bounding box.
  assert.equal(fold.grabs({ x: c.x - 80, y: c.y - 80 }, SPREAD), false);
  assert.equal(fold.grabs({ x: c.x - 70, y: c.y - 70 }, SPREAD), true);
});

test("a corner with nothing behind it cannot be grabbed", () => {
  // On the first leaf there is no previous page, so the left corners have
  // nothing to turn. Reporting them as grabbable would promise a gesture that
  // does nothing.
  const first = controller(0);
  assert.equal(first.grabs({ x: 0, y: SIZE.h }, SPREAD), false);
  assert.equal(first.grabs({ x: SPREAD, y: SIZE.h }, SPREAD), true);

  // And symmetrically at the back of the book.
  const last = controller(10, 10);
  assert.equal(last.grabs({ x: SPREAD, y: SIZE.h }, SPREAD), false);
  assert.equal(last.grabs({ x: 0, y: SIZE.h }, SPREAD), true);
});
