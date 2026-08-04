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
 * A controller on a clock we own — frames *and* timers.
 *
 * The tween reads `performance.now()` and asks for animation frames; the wheel gesture
 * also decides it has ended with a `setTimeout`. All three are stubbed, because a test
 * that stubs only the first two cannot reach any behaviour that happens after a gesture
 * goes idle — which is where the two worst bugs in this file lived. An earlier version
 * modelled a trackpad's momentum tail as wheel events during a `go()` turn, and that is
 * not what a tail is: a tail follows the swipe that drove the fold, after the swipe's own
 * settle has run. It passed while the build turned two pages per flick.
 *
 * `advance(ms)` moves the clock in frame-sized steps, firing timers when they come due and
 * running one round of animation callbacks per step.
 */
function harness({ leaves = 10, leaf = 2 } = {}) {
  const clock = { now: 0 };
  let pending: Array<(t: number) => void> = [];
  const timers: Array<{ id: number; at: number; fn: () => void }> = [];
  let nextTimer = 1;

  const real = {
    now: globalThis.performance?.now,
    raf: globalThis.requestAnimationFrame,
    caf: globalThis.cancelAnimationFrame,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  globalThis.performance = { ...globalThis.performance, now: () => clock.now } as typeof performance;
  globalThis.requestAnimationFrame = ((cb: (t: number) => void) => {
    pending.push(cb);
    return pending.length;
  }) as unknown as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    const id = nextTimer++;
    timers.push({ id, at: clock.now + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => {
    const at = timers.findIndex((t) => t.id === id);
    if (at >= 0) timers.splice(at, 1);
  }) as unknown as typeof clearTimeout;

  const frames: TurnState[] = [];
  const commits: Direction[] = [];
  const fold = new FoldController({
    size: SIZE,
    leafCount: () => leaves,
    currentLeaf: () => leaf,
    onTurn: (turn) => {
      if (turn) frames.push({ ...turn });
    },
    onCommit: (dir) => {
      commits.push(dir);
      // The real owner advances its leaf here, and `#canTurn` consults it.
      leaf = Math.max(0, Math.min(leaves, leaf + dir));
    },
  });

  return {
    fold,
    frames,
    commits,
    advance(ms: number) {
      const until = clock.now + ms;
      while (clock.now < until) {
        clock.now = Math.min(until, clock.now + 16);
        for (const timer of timers.filter((t) => t.at <= clock.now)) {
          const at = timers.indexOf(timer);
          if (at >= 0) timers.splice(at, 1);
          timer.fn();
        }
        // Callbacks registered during this step run on the next one, as they would.
        const due = pending;
        pending = [];
        for (const cb of due) cb(clock.now);
      }
    },
    /** Timers still armed — so a teardown can be checked for leaks. */
    pendingTimers() {
      return timers.length;
    },
    restore() {
      if (real.now) globalThis.performance.now = real.now;
      globalThis.requestAnimationFrame = real.raf;
      globalThis.cancelAnimationFrame = real.caf;
      globalThis.setTimeout = real.setTimeout;
      globalThis.clearTimeout = real.clearTimeout;
    },
  };
}

/** One full programmatic turn, start to commit. */
function runTurn(dir: 1 | -1 = 1): { frames: TurnState[]; commits: number } {
  const h = harness();
  try {
    h.fold.go(dir);
    h.advance(1400);
    return { frames: h.frames, commits: h.commits.length };
  } finally {
    h.restore();
  }
}

/** A trackpad swipe: the burst under the fingers, then the settle once they lift. */
function swipe(h: ReturnType<typeof harness>, sign: 1 | -1, events = 8) {
  for (let i = 0; i < events; i++) {
    h.fold.wheel(sign * Math.round(60 * 0.85 ** i), 0, 400);
    h.advance(16);
  }
  // Fingers off. The gesture notices it has ended and settles.
  h.advance(180);
}

/** What momentum does afterwards: same direction, decaying, gaps widening. */
function momentumTail(h: ReturnType<typeof harness>, sign: 1 | -1) {
  const gaps = [16, 20, 28, 40, 60, 90, 130, 180, 240];
  for (const [i, gap] of gaps.entries()) {
    h.fold.wheel(sign * Math.max(1, Math.round(12 * 0.72 ** i)), 0, 400);
    h.advance(gap);
  }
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
  const h = harness();
  try {
    h.fold.go(1);
    h.advance(700 * after);
    const swallowed = h.fold.wheel(deltaX, 0, 400);
    h.advance(1600);
    return { frames: h.frames, commits: h.commits, swallowed };
  } finally {
    h.restore();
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

test("a swipe's momentum tail cannot turn a second page", () => {
  /*
   * Reported as "now it flips two pages at once", and it was this test that was wrong
   * before it was the code.
   *
   * The tail used to be allowed to queue one turn per gesture. That reads as reasonable
   * and is not: real trackpad momentum mostly continues in the *same* direction as the
   * swipe and keeps arriving past `WHEEL_IDLE_MS`, so the gesture's own settle committed
   * one page and its tail queued another.
   *
   * And the first attempt at this test was worse than useless. It drove the turn with
   * `go()` and called wheel events during it "the tail" — but a tail follows the swipe
   * that drove the fold, after that swipe's settle. Modelled that way it has an
   * antecedent to be compared against; modelled as events out of nowhere it looks exactly
   * like a fresh gesture, which is what a fresh gesture is supposed to look like. The
   * whole sequence has to be real for the assertion to mean anything.
   */
  const h = harness({ leaves: 20 });
  try {
    swipe(h, 1);
    momentumTail(h, 1);
    h.advance(1600);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1], `one swipe should turn one page, turned ${h.commits.length}`);
});

test("a fresh flick during a turn does register, once", () => {
  /*
   * The other half of the tail rule, and the reason it is about acceleration rather than
   * about ignoring the window. Swallowing everything mid-turn measured at half a reader's
   * flicks lost when riffling at three a second — a certainty, not a risk, so worth
   * separating properly.
   *
   * A flick's burst opens with its largest delta, which is larger than whatever the
   * decaying tail had reached: that step up is the hand, and momentum never does it. The
   * rest of the burst decays like a tail and must add nothing, or one flick becomes
   * several pages.
   */
  const h = harness({ leaves: 20 });
  try {
    swipe(h, 1);
    momentumTail(h, 1);
    // The hand goes again while the first page is still in flight.
    for (let i = 0; i < 6; i++) {
      h.fold.wheel(Math.round(60 * 0.85 ** i), 0, 400);
      h.advance(16);
    }
    h.advance(2200);
  } finally {
    h.restore();
  }
  assert.deepEqual(
    h.commits,
    [1, 1],
    `the swipe plus the re-flick, and nothing from the tail — got ${h.commits.length}`,
  );
});

test("riffling: one page per flick, however the flicks fall against the turns", () => {
  /*
   * Six flicks at a steady cadence should turn six pages. Neither more nor fewer, and the
   * count must not depend on where each flick happens to land relative to the turn already
   * running — which is the thing that kept going wrong.
   *
   * This case is here because a browser harness reported three pages from six flicks while
   * the controller, replayed with the same deltas at the same instants, turned seven. Both
   * were wrong and in opposite directions, and neither number could be reasoned about from
   * the other end of the viewer. Driving the controller directly at a range of cadences is
   * what makes the invariant checkable at all.
   */
  const SPAN = 808 * 0.674 * 0.55; // what the viewer computes from its own scale
  for (const cadence of [180, 300, 450, 700, 1100]) {
    const h = harness({ leaves: 30 });
    try {
      for (let f = 0; f < 6; f++) {
        for (let i = 0; i < 6; i++) {
          h.fold.wheel(Math.round(60 * 0.85 ** i), 0, SPAN);
          h.advance(44); // a flick's events, as the browser delivers them
        }
        h.advance(cadence);
      }
      h.advance(4000);
    } finally {
      h.restore();
    }
    assert.equal(
      h.commits.length,
      6,
      `six flicks ${cadence}ms apart should turn six pages, turned ${h.commits.length}`,
    );
    assert.ok(
      h.commits.every((d) => d === 1),
      `every turn should go forward at ${cadence}ms cadence`,
    );
  }
});

test("a single large wheel event with no tail turns one page", () => {
  // A mouse wheel, or a trackpad flick clipped to one event by coalescing. There is no
  // gesture to decay and no tail to discount, and it still has to turn exactly one page.
  const h = harness();
  try {
    h.fold.wheel(220, 0, 300);
    h.advance(2000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1]);
});

test("a flick after a long idle turns one page", () => {
  /*
   * `#wheelLast` survives the gesture's idle deadline on purpose, so this checks that
   * keeping it does not leave the controller deaf to the next gesture minutes later. It
   * matters because the obvious tidy-up — clearing the magnitude when the gesture ends —
   * is what reintroduces the two-pages-per-flick bug, and the reason to keep it needs a
   * test standing next to the reason it looks wrong.
   */
  const h = harness({ leaves: 20 });
  try {
    swipe(h, 1);
    momentumTail(h, 1);
    h.advance(4000); // long enough for anything pending to have run
    swipe(h, 1);
    h.advance(2000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1, 1], `two swipes minutes apart, two pages`);
});

test("alternating flicks go where they are aimed", () => {
  // Forward, back, forward, back. Each is its own gesture with its own tail, and the
  // direction of a fresh gesture is never in doubt.
  const h = harness({ leaves: 20, leaf: 5 });
  try {
    for (const sign of [1, -1, 1, -1] as const) {
      swipe(h, sign);
      momentumTail(h, sign);
      h.advance(2200);
    }
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1, -1, 1, -1]);
});

test("a flick arriving while the previous turn is still settling is not lost", () => {
  // The window that used to swallow half of a reader's input. The second gesture lands
  // squarely inside the first turn's tween and must still be honoured.
  const h = harness({ leaves: 20 });
  try {
    swipe(h, 1);
    h.advance(120); // mid-settle
    swipe(h, 1);
    h.advance(3000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1, 1]);
});

test("a swipe that reverses under the fingers ends where it was last pointed", () => {
  /*
   * One continuous gesture whose direction flips before the settle timer fires — a hand
   * changing its mind mid-swipe. Handled by the driving path rather than the tail rule,
   * since `#wheel` is still non-zero throughout, and the accumulator's sign is what
   * decides. Worth pinning: the two rules above only apply once a gesture has ended, and
   * it would be easy to make a change that quietly routed this case through them.
   */
  const h = harness({ leaves: 20, leaf: 5 });
  try {
    for (let i = 0; i < 5; i++) {
      h.fold.wheel(50, 0, 300);
      h.advance(16);
    }
    // Still the same gesture: no gap longer than the idle deadline.
    for (let i = 0; i < 10; i++) {
      h.fold.wheel(-50, 0, 300);
      h.advance(16);
    }
    h.advance(2200);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [-1], `should turn back, got ${JSON.stringify(h.commits)}`);
});

test("destroy leaves no wheel timer running", () => {
  // A book torn down mid-swipe left the gesture-end callback pending, holding the
  // controller alive to mutate state nobody was reading.
  const h = harness();
  try {
    h.fold.wheel(60, 0, 300);
    assert.ok(h.pendingTimers() > 0, "the swipe should have armed its timers");
    h.fold.destroy();
    /*
     * Checked here, before the clock moves. The first version of this assertion ran after
     * `advance`, by which point a leaked timer has fired and the harness has dropped it
     * from the queue — so it passed against the very code it was written to catch. A
     * teardown test that only looks after the timers would have run is not a teardown
     * test.
     */
    assert.equal(h.pendingTimers(), 0, `${h.pendingTimers()} timer(s) survived destroy`);
    h.advance(3000);
    assert.deepEqual(h.commits, [], "nothing should commit after destroy");
  } finally {
    h.restore();
  }
});

test("a lifted corner does not stop a swipe from turning the page", () => {
  /*
   * A hover peel is emitted as a turn — deliberately, so the geometry and painting are
   * shared — which makes "is a turn in flight" the wrong question to ask on its own. The
   * guard above nearly shipped without this exclusion, and the cost would have been every
   * swipe silently failing whenever the cursor was resting near a corner: the most common
   * place for it to be, since that is where you reach to turn a page.
   */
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
  try {
    const fold = new FoldController({
      size: SIZE,
      leafCount: () => 10,
      currentLeaf: () => 2,
      onTurn: (turn) => {
        if (turn) frames.push({ ...turn });
      },
      onCommit: () => {},
    });
    // Rest the cursor on the bottom-right corner so the peel arms, and let it animate.
    fold.hover({ x: SPREAD, y: SIZE.h }, SPREAD);
    for (let i = 0; i < 8 && pending.length > 0; i++) {
      const step = pending.shift()!;
      clock.now += 16;
      step(clock.now);
    }
    assert.ok(frames.some((f) => f.peel), "the corner should have lifted");

    const before = frames.length;
    fold.wheel(60, 0, 400);
    const after = frames.slice(before);
    assert.ok(after.length > 0, "the swipe should have moved the fold");
    assert.ok(
      after.some((f) => !f.peel && f.p > 0.05),
      `the swipe should drive a real fold, saw ${after.map((f) => `${f.peel ? "peel" : "turn"}@${f.p.toFixed(2)}`).join(" ")}`,
    );
  } finally {
    if (real.now) globalThis.performance.now = real.now;
    globalThis.requestAnimationFrame = real.raf;
    globalThis.cancelAnimationFrame = real.caf;
  }
});

test("reduced motion still turns the page, without animating it", () => {
  /*
   * The accessibility requirement, and the reason it is asserted on the *commit* rather than
   * on a duration: a reader who has asked their system for less motion must still be able to
   * read the book, so the page has to change. It just must not travel.
   *
   * Guarding only `flipMs` would have passed the check that drives an arrow key while leaving
   * every other path animating — the queued-turn floor at 340ms, a released drag at 200ms, a
   * spring-back at 240ms, a wheel settle at 200ms, the corner peel at 160/220ms. None of those
   * are derived from `flipMs`, which is why the controller gates each one instead.
   */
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
      flipMs: () => 700,
      reduceMotion: () => true,
      onTurn: (turn) => {
        if (turn) frames.push({ ...turn });
      },
      onCommit: (dir) => commits.push(dir),
    });
    fold.go(1);
    for (let i = 0; i < 20 && pending.length > 0; i++) {
      const step = pending.shift()!;
      clock.now += 16;
      step(clock.now);
    }
  } finally {
    if (real.now) globalThis.performance.now = real.now;
    globalThis.requestAnimationFrame = real.raf;
    globalThis.cancelAnimationFrame = real.caf;
  }

  assert.deepEqual(commits, [1], "the page still turns");
  assert.ok(
    frames.length <= 1,
    `the sheet should not travel: ${frames.length} animated frames, progress ${frames.map((f) => f.p.toFixed(2)).join(", ")}`,
  );
});

test("the default turn is untouched by the reduced-motion option", () => {
  // The other half of the promise: nobody who has not asked for less motion gets a different
  // book. Same construction, `reduceMotion` absent, and the turn animates as it always did.
  const { frames, commits } = runTurn(1);
  assert.equal(commits, 1);
  assert.ok(frames.length > 20, `expected a full animation, got ${frames.length} frames`);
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
