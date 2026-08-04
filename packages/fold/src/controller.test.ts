import assert from "node:assert/strict";
import test from "node:test";
import { FoldController } from "./controller.js";
import type { TurnState } from "./controller.js";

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

/**
 * Run a whole turn on a clock we own, and hand back every state it emitted.
 *
 * The tween reads `performance.now()` and asks for frames, so both are stubbed: this
 * drives the turn a frame at a time to completion, deterministically, with no timers and
 * no real clock. It is the only way to assert what the *last* frame of a turn looked
 * like, which is where the interesting failures are.
 */
function runTurn(dir: 1 | -1 = 1): { frames: TurnState[]; commits: number } {
  const clock = { now: 0 };
  const pending: Array<(t: number) => void> = [];
  const real = {
    now: globalThis.performance?.now,
    raf: globalThis.requestAnimationFrame,
    caf: globalThis.cancelAnimationFrame,
  };
  globalThis.performance = {
    ...globalThis.performance,
    now: () => clock.now,
  } as typeof performance;
  globalThis.requestAnimationFrame = ((cb: (t: number) => void) =>
    pending.push(cb)) as unknown as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

  const frames: TurnState[] = [];
  let commits = 0;
  try {
    const fold = new FoldController({
      size: SIZE,
      leafCount: () => 10,
      currentLeaf: () => 2,
      onTurn: (turn) => {
        if (turn) frames.push({ ...turn });
      },
      onCommit: () => commits++,
    });
    fold.go(dir);
    // 16ms a frame, generously bounded: a 700ms turn needs ~44.
    for (let i = 0; i < 400 && pending.length > 0; i++) {
      const step = pending.shift()!;
      clock.now += 16;
      step(clock.now);
    }
  } finally {
    if (real.now) globalThis.performance.now = real.now;
    globalThis.requestAnimationFrame = real.raf;
    globalThis.cancelAnimationFrame = real.caf;
  }
  return { frames, commits };
}

test("a turn does not commit until the sheet has landed", () => {
  /*
   * The regression this exists for: the turn used to stop at p = 0.93 and commit there,
   * on the belief that nothing was visible past that point. It was not true. At 0.93 the
   * folded sheet's far edge is still 7% of a page width short of where it comes to rest,
   * and the page underneath still shows a strip of the spread being left behind — so the
   * commit swapped both, and the sheet crossed the remaining distance in a single frame.
   * Measured on the running book: cut off after 417ms of a 700ms tween while the edge was
   * still moving 20px per frame, then a 116px jump.
   *
   * So the assertion is geometric rather than about the number 0.93: wherever the tween
   * stops, the corner has to have arrived. `cornerX` puts the far edge at `-w` at p = 1.
   */
  const { frames, commits } = runTurn(1);
  assert.equal(commits, 1, "the turn commits");
  const last = frames[frames.length - 1];
  assert.ok(frames.length > 20, `a 700ms turn should render many frames, got ${frames.length}`);
  assert.ok(
    last.p > 0.999,
    `the last frame should be at the end of the turn, was p=${last.p.toFixed(4)}`,
  );
  assert.ok(
    Math.abs(last.px - -SIZE.w) < 1,
    `the corner should reach the far edge (${-SIZE.w}px), stopped at ${last.px.toFixed(1)}px`,
  );
});

/**
 * Drive a turn, interrupt it partway with a wheel event, and report what happened.
 *
 * `after` is the fraction of the tween elapsed when the wheel event lands.
 */
function interruptWithWheel(deltaX: number, after = 0.4) {
  const clock = { now: 0 };
  const pending: Array<(t: number) => void> = [];
  const real = {
    now: globalThis.performance?.now,
    raf: globalThis.requestAnimationFrame,
    caf: globalThis.cancelAnimationFrame,
  };
  globalThis.performance = { ...globalThis.performance, now: () => clock.now } as typeof performance;
  globalThis.requestAnimationFrame = ((cb: (t: number) => void) =>
    pending.push(cb)) as unknown as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

  const frames: TurnState[] = [];
  const commits: Direction[] = [];
  try {
    const fold = new FoldController({
      size: SIZE,
      leafCount: () => 10,
      currentLeaf: () => 2,
      onTurn: (turn) => {
        if (turn) frames.push({ ...turn });
      },
      onCommit: (dir) => commits.push(dir),
    });
    fold.go(1);
    const interruptAt = Math.round((700 * after) / 16);
    let swallowed: boolean | null = null;
    for (let i = 0; i < 400 && pending.length > 0; i++) {
      if (i === interruptAt) swallowed = fold.wheel(deltaX, 0, 400);
      const step = pending.shift()!;
      clock.now += 16;
      step(clock.now);
    }
    return { frames, commits, swallowed };
  } finally {
    if (real.now) globalThis.performance.now = real.now;
    globalThis.requestAnimationFrame = real.raf;
    globalThis.cancelAnimationFrame = real.caf;
  }
}

test("a wheel event during a turn cannot reverse it", () => {
  /*
   * The bug this exists for, reported as "when I flip pages it returns back to the
   * previous one frequently".
   *
   * `go` queues a turn that arrives while one is in flight. `wheel` did not: it called
   * `cancelAnimationFrame` on whatever was running and took the page over. A trackpad
   * swipe does not stop when the finger lifts — momentum keeps delivering events, and
   * their horizontal sign can flip — so a tail event landing inside the 700ms tween
   * killed the commit and drove a backward fold instead. The leaf never advanced, so the
   * reader was returned to the spread they had just left.
   */
  const { frames, commits } = interruptWithWheel(-40);
  assert.ok(
    frames.every((f) => f.dir === 1),
    `every frame should belong to the forward turn, saw ${[...new Set(frames.map((f) => f.dir))].join("/")}`,
  );
  assert.deepEqual(commits, [1], "the forward turn still commits");
});

test("a wheel event during a turn is swallowed, not handed to the browser", () => {
  // Returning false lets the page scroll and lets Chrome claim the gesture as a
  // back-navigation, which is its own way of leaving the spread.
  const { swallowed } = interruptWithWheel(-40);
  assert.equal(swallowed, true);
});

test("a wheel swipe during a turn queues one more turn, not one per event", () => {
  // A trackpad delivers dozens of events per swipe. Queueing each would riffle several
  // pages from one gesture; queueing none would make a swipe mid-turn feel ignored.
  const clock = { now: 0 };
  const pending: Array<(t: number) => void> = [];
  const real = {
    now: globalThis.performance?.now,
    raf: globalThis.requestAnimationFrame,
    caf: globalThis.cancelAnimationFrame,
  };
  globalThis.performance = { ...globalThis.performance, now: () => clock.now } as typeof performance;
  globalThis.requestAnimationFrame = ((cb: (t: number) => void) =>
    pending.push(cb)) as unknown as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;

  const commits: Direction[] = [];
  try {
    const fold = new FoldController({
      size: SIZE,
      leafCount: () => 20,
      currentLeaf: () => 2,
      onTurn: () => {},
      onCommit: (dir) => commits.push(dir),
    });
    fold.go(1);
    for (let i = 0; i < 400 && pending.length > 0; i++) {
      // A burst of same-direction events, as one swipe produces.
      if (i >= 10 && i < 22) fold.wheel(30, 0, 400);
      const step = pending.shift()!;
      clock.now += 16;
      step(clock.now);
    }
  } finally {
    if (real.now) globalThis.performance.now = real.now;
    globalThis.requestAnimationFrame = real.raf;
    globalThis.cancelAnimationFrame = real.caf;
  }
  assert.deepEqual(commits, [1, 1], `expected the turn plus one queued, got ${commits.length}`);
});

test("a turn is monotonic — no frame moves the sheet backwards", () => {
  // A truncated turn plus a commit is one kind of discontinuity; a non-monotonic tween
  // is the other, and it would read the same way to someone watching.
  const { frames } = runTurn(1);
  for (let i = 1; i < frames.length; i++) {
    assert.ok(
      frames[i].p >= frames[i - 1].p,
      `frame ${i} went backwards: ${frames[i - 1].p} → ${frames[i].p}`,
    );
    assert.ok(frames[i].px <= frames[i - 1].px, `corner ${i} moved back toward the spine`);
  }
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
