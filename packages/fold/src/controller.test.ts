import assert from "node:assert/strict";
import test from "node:test";
import { FoldController } from "./controller.js";
import type { PeelCorner, TurnState } from "./controller.js";
import type { Direction } from "./geometry.js";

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
   * The reference product turns from the middle of its outer edge as readily as from a corner — driven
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
 *
 * `cancelAnimationFrame` really cancels here, and that is not a detail. It was a no-op
 * stub, which meant a tween the controller had cancelled kept painting anyway — so this
 * harness could not have caught a cancel that was never issued, and could not tell a fold
 * handed cleanly from one frame loop to another from two loops fighting over the same
 * `#turn`. Both are failures this file now asserts against, so the ids have to be real.
 */
function harness({ leaves = 10, leaf = 2 } = {}) {
  const clock = { now: 0 };
  let pending: Array<{ id: number; cb: (t: number) => void }> = [];
  const timers: Array<{ id: number; at: number; fn: () => void }> = [];
  let nextTimer = 1;
  let nextFrame = 1;

  const real = {
    now: globalThis.performance?.now,
    raf: globalThis.requestAnimationFrame,
    caf: globalThis.cancelAnimationFrame,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  globalThis.performance = { ...globalThis.performance, now: () => clock.now } as typeof performance;
  globalThis.requestAnimationFrame = ((cb: (t: number) => void) => {
    const id = nextFrame++;
    pending.push({ id, cb });
    return id;
  }) as unknown as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    const at = pending.findIndex((frame) => frame.id === id);
    if (at >= 0) pending.splice(at, 1);
  }) as typeof cancelAnimationFrame;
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
  /** Clock reading at each commit, so a turn's duration can be asserted on. */
  const commitAt: number[] = [];
  const peels: PeelCorner[] = [];
  /** Every `onHeading`, in order — where the reader's progress should be shown going. */
  const headings: Array<Direction | 0> = [];
  const fold = new FoldController({
    size: SIZE,
    leafCount: () => leaves,
    currentLeaf: () => leaf,
    onTurn: (turn) => {
      if (turn) frames.push({ ...turn });
    },
    onPeel: (corner) => peels.push(corner),
    onHeading: (dir) => headings.push(dir),
    onCommit: (dir) => {
      commits.push(dir);
      commitAt.push(clock.now);
      // The real owner advances its leaf here, and `#canTurn` consults it.
      leaf = Math.max(0, Math.min(leaves, leaf + dir));
    },
  });

  return {
    fold,
    frames,
    commits,
    commitAt,
    peels,
    headings,
    now: () => clock.now,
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
        for (const frame of due) frame.cb(clock.now);
      }
    },
    /**
     * Run the frames already requested, handing them `ts` without moving the clock.
     *
     * A browser stamps every callback in a frame with the frame's start, and input is handled
     * inside that frame before its callbacks run — always for a pointermove, which Chrome aligns
     * to the frame, and for a key press or a release whenever it lands between the vsync and the
     * frame's start. So the first callback of a tween begun from input is regularly handed a time
     * *earlier* than the `performance.now()` the tween started from. Measured on the production
     * build: every hover, and one keyed turn in eight.
     */
    frame(ts: number) {
      const due = pending;
      pending = [];
      for (const f of due) f.cb(ts);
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

/**
 * Comfortably past the end of any unprompted turn.
 *
 * Every turn now runs for exactly `flipMs` — 700ms at the harness's default — where a lone press
 * once ran at `flipMs * 2.4` and a queued one at `flipMs * 0.64`. This stays well clear of the
 * longest of them rather than tracking the current number: four tests once advanced 1400 or 1600ms,
 * which cleared the duration of the day and not its successor, and reported a turn that had not
 * finished as a turn that never committed. Named rather than repeated, so the next change to the
 * curve moves one number.
 */
const PAST_A_LONE_TURN = 2400;

/** One full programmatic turn, start to commit. */
function runTurn(dir: 1 | -1 = 1): { frames: TurnState[]; commits: number } {
  const h = harness();
  try {
    h.fold.go(dir);
    h.advance(PAST_A_LONE_TURN);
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
    h.advance(PAST_A_LONE_TURN);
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

test("a swipe at the end of the book is swallowed too", () => {
  /*
   * The other refusal, and the one that got the opposite answer for forty lines' worth of
   * reasoning that says it should not have.
   *
   * `wheel` returned false when `#canTurn` said there was nothing left to turn. It reads
   * as honest — the gesture did nothing, so hand it back — but the caller only calls
   * preventDefault on a true, and Chrome takes an unprevented horizontal wheel as a
   * back-navigation. The last page of a book is exactly where a reader keeps swiping,
   * because the page has stopped responding, so the one place the fold refused was the one
   * place the swipe navigated out of the book.
   *
   * The assertion above this one flipped with the code. "Refuse to turn" and "hand the
   * gesture to the browser" are separate decisions and only the first belongs here.
   */
  const h = harness({ leaves: 6, leaf: 6 }); // nothing left forward
  try {
    assert.equal(
      h.fold.wheel(60, 0, 400),
      true,
      "a boundary swipe must still be preventDefault'd",
    );
    h.advance(2000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [], "and it still must not turn a page it cannot turn");
  assert.deepEqual(h.frames, [], "nor move a sheet that has nowhere to go");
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

test("a keyed turn moves like paper: most of the way at once, then drifting down to rest", () => {
  /*
   * The reader's words for the difference from the reference product were "snowfall" against our
   * "iceball", and the reference's own code says why. Every turn it animates runs the corner along
   * `smoothstep(easeOutCirc(t))`: half the travel in the first ~13% of the turn, then a long float
   * over the last few percent — the way a light sheet moves when air catches it. Ours arrived with
   * momentum: a curve fitted to a screencast that could see neither the opening rush (frames
   * dropped) nor the slow settle (below its change threshold), and so averaged both away.
   *
   * The two numbers are that law, worked by hand, at two points of a 900ms turn:
   *   k = 0.16   easeOutCirc = √(1 − 0.84²) = 0.5426   smoothstep → 0.564
   *   k = 2/3    easeOutCirc = √(1 − (1/3)²) = 0.9428  smoothstep → 0.9906
   * The momentum curve this replaces sat at 0.345 and 0.922 there.
   */
  const { frames } = runTurn(1);
  // The harness steps 16ms frames from t = 0, so frame i was drawn at 16·(i + 1)ms.
  const at = (ms: number) => frames[Math.round(ms / 16) - 1].p;

  assert.ok(at(144) >= 0.5, `at 144ms of 900 the sheet should be past halfway, was at ${at(144).toFixed(3)}`);
  assert.ok(at(608) >= 0.985, `the last third should be a drift, but ${((1 - at(608)) * 100).toFixed(1)}% of the turn was still to go at 608ms`);
});

test("a hovered corner lifts over half a second and settles back over most of one", () => {
  /*
   * The reference lifts a hovered corner with `easeOutCirc` over 500ms and lowers it over 800ms.
   * Ours took 160 and 220 — a corner that pops rather than one that rises, and read beside the
   * reference as the same heaviness as the turn.
   *
   * At 192ms of a 500ms lift, `√(1 − 0.616²)` = 0.79 of the way up; the old lift had finished at
   * 160. At 400ms of an 800ms drop, `√(1 − 0.5²)` = 0.866 of the way down, so 13% of the lift is
   * still there; the old drop had finished at 220.
   */
  const h = harness();
  try {
    h.fold.hover({ x: SPREAD, y: SIZE.h }, SPREAD);
    h.advance(192);
    const rising = h.frames[h.frames.length - 1].p;
    h.advance(500);
    const lift = h.frames[h.frames.length - 1].p;
    assert.ok(lift > 0, "the corner should be lifted");
    assert.ok(rising < lift * 0.9, `at 192ms the corner was already ${((rising / lift) * 100).toFixed(0)}% up`);

    h.fold.hover({ x: SPREAD / 2, y: SIZE.h / 2 }, SPREAD); // away: the drop starts
    h.advance(400);
    assert.ok(h.fold.turn !== null, "400ms into the drop the corner should still be coming down");
    assert.ok(h.fold.turn!.p > lift * 0.05, `400ms in, only ${((h.fold.turn!.p / lift) * 100).toFixed(1)}% of the lift was left`);
    h.advance(450);
    assert.equal(h.fold.turn, null, "flat again within 850ms");
  } finally {
    h.restore();
  }
});

// — where the turn is heading ——————————————————————————————

/*
 * The progress rail moved at the commit, ~900ms into a turn and ~300ms after the page had visibly
 * landed: "the progress bar moves along with it after a few ms". Asked for at the turn's start
 * instead (2026-12-02). The start of a turn is the moment it is decided — at once for a key or a
 * button, at the release for a hand, which can still take the page back — so that is when the
 * controller says where it is heading, and a spring-back says it is going home.
 */
test("a keyed turn says where it is heading as it sets off, not when it lands", () => {
  const h = harness();
  try {
    h.fold.go(1);
    assert.deepEqual(h.headings, [1], "heading forward before the first frame");
    h.advance(PAST_A_LONE_TURN);
    assert.deepEqual(h.headings, [1], "and nothing more at the commit");
    assert.equal(h.commits.length, 1);
  } finally {
    h.restore();
  }
});

test("a drag says nothing while held, then where it is going when let go", () => {
  const h = harness();
  try {
    h.fold.pointerDown({ x: SPREAD, y: SIZE.h }, SPREAD, 900);
    for (let i = 1; i <= 10; i++) {
      h.advance(16);
      h.fold.pointerMove({ x: SPREAD - i * 70, y: SIZE.h - i * 4 }, SPREAD, 900 - i * 70);
    }
    assert.deepEqual(h.headings, [], "the hand can still take it back");
    h.fold.pointerUp();
    assert.deepEqual(h.headings, [1]);
    h.advance(PAST_A_LONE_TURN);
    assert.equal(h.commits.length, 1);
  } finally {
    h.restore();
  }
});

test("a drag that springs back says it is going home", () => {
  const h = harness();
  try {
    creep(h, 10);
    h.fold.pointerUp();
    assert.deepEqual(h.headings, [0]);
    h.advance(PAST_A_LONE_TURN);
    assert.equal(h.commits.length, 0);
  } finally {
    h.restore();
  }
});

test("a hovered corner is not heading anywhere", () => {
  const h = harness();
  try {
    h.fold.hover({ x: SPREAD, y: SIZE.h }, SPREAD);
    h.advance(1000);
    h.fold.hover({ x: SPREAD / 2, y: SIZE.h / 2 }, SPREAD);
    h.advance(1000);
    assert.deepEqual(h.headings, []);
  } finally {
    h.restore();
  }
});

// — the shape of a hovered corner ——————————————————————————

/*
 * Reported as "flickering when I hover the trackpad on the book, like a flash, and for a second
 * it shows part of a page". Photographed held against the reference product: theirs folds back a
 * small dog-ear at the very corner, about 5% of the page across; ours rolled up a bright strip
 * down nearly the whole outer edge. The peel moved the corner along the turn's arc — 2w·p across
 * and only `sin(πp)·64` up, 58px by 9px here — so its crease stood almost vertical and curled the
 * full height of the page. And any cursor within the edge band, anywhere down the page, set it off.
 */
function liftedCorner(at: { x: number; y: number }) {
  const h = harness();
  try {
    h.fold.hover(at, SPREAD);
    h.advance(700);
    return h.fold.turn;
  } finally {
    h.restore();
  }
}

for (const [name, cornerY] of [
  ["bottom", SIZE.h],
  ["top", 0],
] as const) {
  test(`a hovered ${name} corner folds back as a dog-ear, not a strip down the edge`, () => {
    const turn = liftedCorner({ x: SPREAD, y: cornerY });
    assert.ok(turn?.peel, "the corner should have lifted");
    // Page-local: the right-hand leaf's outer corner is (w, cornerY).
    const dx = SIZE.w - turn.px;
    const dy = Math.abs(turn.py - cornerY);
    assert.ok(Math.abs(dx - dy) < 1, `a dog-ear comes in on the diagonal, moved ${dx.toFixed(1)} across and ${dy.toFixed(1)} up`);
    assert.ok(dx > 0.035 * SIZE.w && dx < 0.065 * SIZE.w, `about 5% of the page across, was ${((dx / SIZE.w) * 100).toFixed(1)}%`);
  });
}

/*
 * Fingers resting on a trackpad drift. Every horizontal-dominant wheel event used to drive the
 * fold, so 15px of drift lifted the bottom corner to p = 0.022 — a sliver of the next page — and
 * the spring-back took most of a second to put it down: the other half of "for a second it shows
 * part of a page". Over a corner that was already lifted it was worse, because the wheel dropped
 * the peel in one frame (p 0.045 → 0.003) before lifting its own fold: a flash.
 */
const DRIFT = [2, 3, 4, 3, 2, 1];

test("a few pixels of sideways trackpad drift do not lift the page", () => {
  const h = harness();
  try {
    for (const dx of DRIFT) {
      h.fold.wheel(dx, 1, 400);
      h.advance(16);
    }
    h.advance(1000);
    assert.equal(h.frames.length, 0, `drift drew ${h.frames.length} frames of fold, up to p=${Math.max(0, ...h.frames.map((f) => f.p)).toFixed(3)}`);
  } finally {
    h.restore();
  }
});

test("the dead zone does not shorten a swipe that clears the commit threshold", () => {
  /*
   * The acceptance suite's trackpad flick — 60px decaying by 0.85 a frame, 291px in all — over a
   * 1300px span reaches p = 0.224, just past `WHEEL_COMMIT_AT`. Taking the dead zone off its travel
   * left 0.208, and on the DPR 1 layout the page sprang back instead of turning.
   */
  const h = harness();
  try {
    for (let i = 0; i < 8; i++) {
      h.fold.wheel(Math.round(60 * 0.85 ** i), 0, 1300);
      h.advance(16);
    }
    h.advance(PAST_A_LONE_TURN);
    assert.equal(h.commits.length, 1, "a swipe past the threshold turns the page");
  } finally {
    h.restore();
  }
});

test("trackpad drift over a lifted corner leaves the corner as it is", () => {
  const h = harness();
  try {
    h.fold.hover({ x: SPREAD, y: SIZE.h }, SPREAD);
    h.advance(700);
    const lifted = h.frames[h.frames.length - 1];
    const before = h.frames.length;
    for (const dx of DRIFT) {
      h.fold.wheel(dx, 1, 400);
      h.advance(16);
    }
    const after = h.frames.slice(before);
    assert.ok(after.every((f) => f.peel && f.p === lifted.p), "the corner should neither drop nor turn");
    assert.ok(h.fold.turn?.peel, "and still be up");
  } finally {
    h.restore();
  }
});

test("the middle of the outer edge does not lift a corner on hover", () => {
  // Pressing there still grabs — see "an edge grab is accepted along the whole height". Only the
  // corner itself is offered by a passing cursor.
  assert.equal(liftedCorner({ x: SPREAD - 10, y: SIZE.h / 2 }), null);
});

// — a frame stamped before the input that started it ———————————————

/** Every number a frame hands the renderer, so one test can say "nothing undrawable". */
function drawable(turn: TurnState): boolean {
  return Number.isFinite(turn.p) && Number.isFinite(turn.px) && Number.isFinite(turn.py);
}

test("a hovered corner's first frame is drawable when the frame began before the hover", () => {
  /*
   * `easeOutCirc` is `√(1 − (k − 1)²)`, which is not a number for k < 0. The power curve it
   * replaced went slightly negative there and nobody could see it; this one handed the renderer
   * NaN, which drew no sheet at all for a frame — the corner flickered on every hover, in and
   * out, 10 times in 10 on the production build.
   */
  const h = harness();
  try {
    h.advance(32);
    h.fold.hover({ x: SPREAD, y: SIZE.h }, SPREAD);
    h.frame(h.now() - 1);
    h.advance(600);
    h.fold.hover({ x: SPREAD / 2, y: SIZE.h / 2 }, SPREAD);
    h.frame(h.now() - 1);
    const bad = h.frames.filter((f) => !drawable(f));
    assert.equal(bad.length, 0, `${bad.length} undrawable frame(s), first p = ${bad[0]?.p}`);
  } finally {
    h.restore();
  }
});

test("a keyed turn's first frame is drawable when the frame began before the key", () => {
  const h = harness();
  try {
    h.advance(32);
    h.fold.go(1);
    h.frame(h.now() - 1);
    const first = h.frames[0];
    assert.ok(first && drawable(first), `first frame p = ${first?.p}`);
    assert.ok(first.p >= 0 && first.p < 0.05, `the turn should start where the page lies, not at p = ${first.p}`);
  } finally {
    h.restore();
  }
});

test("a released drag's first frame is drawable when the frame began before the release", () => {
  const h = harness();
  try {
    h.advance(32);
    h.fold.pointerDown({ x: SPREAD, y: SIZE.h }, SPREAD, 900);
    for (let i = 1; i <= 10; i++) {
      h.advance(16);
      h.fold.pointerMove({ x: SPREAD - i * 70, y: SIZE.h - i * 4 }, SPREAD, 900 - i * 70);
    }
    const held = h.frames[h.frames.length - 1];
    h.fold.pointerUp();
    h.frame(h.now() - 1);
    const first = h.frames[h.frames.length - 1];
    assert.ok(drawable(first), `first settle frame p = ${first.p}`);
    assert.ok(Math.abs(first.px - held.px) < 1, `the sheet should leave from under the hand, moved ${first.px - held.px}px`);
  } finally {
    h.restore();
  }
});

// — a lifted corner is not a turn ————————————————————————————

test("a resting peel does not swallow a clicked or keyed turn", () => {
  /*
   * Reported as the arrow keys and the Next button doing nothing, then doing everything at
   * once. `go` asked `if (this.#turn)` and treated a hover peel as a turn in flight. A peel
   * holds `#turn` for as long as the cursor stays near the corner, which has no time limit,
   * so with the pointer parked where a reader reaches to turn a page every press queued and
   * nothing drained — there was no settle running to drain it. Reproduced exactly here:
   * three presses, zero turns, and then a single later Next click riffling three pages.
   *
   * `wheel` and `hover` already excluded peels, each with its own note saying why. This is
   * the third call site that has to know, which is why the exclusion now reads the same in
   * all three.
   */
  const h = harness({ leaves: 20 });
  try {
    h.fold.hover({ x: SPREAD, y: SIZE.h }, SPREAD);
    h.advance(300); // lifted, and resting there for as long as the cursor stays
    assert.deepEqual(h.peels, ["rb"], "the corner should be up before the presses");

    h.fold.go(1);
    h.advance(PAST_A_LONE_TURN);
    assert.deepEqual(h.commits, [1], "the first press has to turn the page, not queue it");

    h.fold.go(1);
    h.fold.go(1);
    h.advance(4000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1, 1, 1], "and the rest arrive as pressed, not in a burst");
});

test("coming back to a corner mid-retract lights the cursor again", () => {
  /*
   * `onPeel` is the only affordance the grab gesture has — the viewer turns it into the
   * cursor — so a corner that is up with the cursor off is a corner the reader has no
   * reason to believe in.
   *
   * Leaving a corner fires `onPeel(null)` at once but keeps `#peel` alive for the length of
   * its 220ms drop. Coming back inside that window matched `#peel.corner`, so the guard in
   * `hover` skipped the announcement while still re-lifting the corner, and nothing fired
   * again until the pointer left the radius a second time. Easy to hit: the retract radius
   * is deliberately wider than the arm radius, so drifting around near a corner crosses
   * this boundary constantly.
   */
  const h = harness();
  try {
    h.fold.hover({ x: SPREAD, y: SIZE.h }, SPREAD);
    h.advance(300);
    assert.deepEqual(h.peels, ["rb"]);

    h.fold.hover({ x: SPREAD / 2, y: SIZE.h / 2 }, SPREAD); // away: the drop starts
    assert.deepEqual(h.peels, ["rb", null]);
    h.advance(32); // still dropping — `#peel` outlives the announcement on purpose

    h.fold.hover({ x: SPREAD, y: SIZE.h }, SPREAD);
    assert.deepEqual(
      h.peels,
      ["rb", null, "rb"],
      "the corner lifts again, so the cursor has to be told again",
    );
    h.advance(300);
    const last = h.frames[h.frames.length - 1];
    // Most of the way back up to the peel's full lift — 0.025 since the peel became a dog-ear.
    assert.ok(last.peel && last.p > 0.02, `and the corner really is up, at p=${last.p}`);
  } finally {
    h.restore();
  }
});

// — turns asked for while something else is happening ————————————

test("two turns asked for in the same task are both honoured", () => {
  /*
   * `#settle` schedules a rAF and assigns nothing, so `#turn` stayed null until that
   * callback ran a frame later. Both calls below therefore saw an idle controller, and the
   * second one's `#settle` cancelled the first one's frame and took its place: two presses,
   * one page. A held arrow key delivers repeats in pairs often enough for this to be the
   * ordinary case rather than a race.
   *
   * The harness cannot fake this — it is the real ordering. Nothing runs between the two
   * calls, which is the entire point.
   */
  const h = harness({ leaves: 20 });
  try {
    h.fold.go(1);
    h.fold.go(1);
    h.advance(4000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1, 1], `two presses, two pages — got ${h.commits.length}`);
});

test("every turn in a burst takes the same time as a lone one", () => {
  /*
   * This test used to assert the opposite, and the history is the reason it is worth keeping.
   *
   * There were two durations: `flipMs * 2.4` for a press that arrived on an idle book, and
   * `flipMs * 0.64` floored at 340ms for one that arrived behind a running turn. 1680ms and
   * 448ms at the default — a 3.75x step in speed, crossed on the second press of any burst.
   * Successive rounds of tuning went into which turn got which curve, and an earlier version
   * of this test pinned that split in place: it required the first span to exceed 1000ms and
   * the rest to come in under 800.
   *
   * The product being matched has one speed — 623ms, measured on the same document over four
   * runs, with no second mode. So the invariant inverts: what has to be guarded now is that
   * no turn is special. A reader flipping through a book crosses this path constantly, and a
   * step here is the thing they feel.
   *
   * Asserted as a ratio between spans rather than against `flipMs` itself, so retuning the
   * duration cannot break it and reintroducing a second curve cannot pass it. Elapsed clock
   * between commits, because the duration is chosen in one place and consumed in another, and
   * the gap between commits is the only part a reader sees.
   */
  const h = harness({ leaves: 20 });
  try {
    h.fold.go(1);
    h.fold.go(1);
    h.fold.go(1);
    h.advance(8000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1, 1, 1]);
  const spans = h.commitAt.map((at, i) => at - (i > 0 ? h.commitAt[i - 1] : 0));
  const slowest = Math.max(...spans);
  const quickest = Math.min(...spans);
  assert.ok(
    slowest / quickest < 1.25,
    `every turn should run at one speed, got ${spans.map((s) => `${s}ms`).join(", ")}`,
  );
});

// — a hand landing on something already moving ————————————————

test("grabbing a page in flight continues it instead of dropping it", () => {
  /*
   * `pointerDown` cancelled the tween and emitted null, so the fold vanished in one frame,
   * `onCommit` never ran, and the spread the reader had just watched leave came back. The
   * assertion is monotonicity across the whole sequence rather than any single value: a
   * sheet that goes 0.48 → 0 → 0.48 commits in the end too, so counting commits cannot tell
   * the fixed case from the broken one. What a reader sees is the sheet going backwards.
   */
  const h = harness({ leaves: 20 });
  try {
    h.fold.go(1);
    h.advance(400); // well into the 700ms tween, and not past its end
    const caught = h.frames[h.frames.length - 1];
    assert.ok(caught.p > 0.2, `the sheet should be well under way, was p=${caught.p.toFixed(3)}`);

    const before = h.frames.length;
    h.fold.pointerDown({ x: SPREAD, y: SIZE.h }, SPREAD, 900);
    assert.ok(
      h.frames.length > before,
      "the press should hand the fold over, and a handover is a frame — not a cleared fold",
    );
    const held = h.frames[h.frames.length - 1];
    assert.ok(
      Math.abs(held.p - caught.p) < 1e-9,
      `the press moved the sheet from ${caught.p.toFixed(3)} to ${held.p.toFixed(3)}`,
    );

    // Released without moving. A tap on a sheet already part way over means "carry on",
    // not "start again from flat".
    h.fold.pointerUp();
    h.advance(3000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1], "the interrupted turn still lands");
  for (let i = 1; i < h.frames.length; i++) {
    assert.ok(
      h.frames[i].p >= h.frames[i - 1].p - 1e-9,
      `frame ${i} sent the sheet back: ${h.frames[i - 1].p.toFixed(3)} → ${h.frames[i].p.toFixed(3)}`,
    );
  }
  const last = h.frames[h.frames.length - 1];
  assert.ok(last.p > 0.999, `and it has to arrive, not stop short — ended at p=${last.p}`);
});

test("a drag that caught a turn moves it from where it was, not from the finger", () => {
  /*
   * The other half of the handover. Continuing at the press and then snapping on the first
   * move is the same discontinuity a frame later, and the flying sheet's corner is most of
   * a page-width away from the finger that caught it, so the snap would be large.
   *
   * So the drag carries the offset and tracks movement one to one: a pixel of finger is a
   * pixel of fold. The tolerance is not zero because `bind` still has the last word on
   * whether a fold is geometrically possible, and it is entitled to pull the corner in.
   */
  const h = harness({ leaves: 20 });
  try {
    h.fold.go(1);
    h.advance(600);
    const caught = h.frames[h.frames.length - 1];
    h.fold.pointerDown({ x: SPREAD, y: SIZE.h }, SPREAD, 900);
    h.fold.pointerMove({ x: SPREAD - 1, y: SIZE.h }, SPREAD, 899);
    const moved = h.frames[h.frames.length - 1];
    assert.ok(
      Math.abs(moved.p - caught.p) < 0.01,
      `one pixel of drag moved the fold from ${caught.p.toFixed(3)} to ${moved.p.toFixed(3)}`,
    );
    // And it is still a drag: pulling further over commits, pulling back springs.
    h.fold.pointerMove({ x: SPREAD - 400, y: SIZE.h }, SPREAD, 500);
    h.fold.pointerUp();
    h.advance(3000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1]);
});

test("a press mid-swipe takes the wheel's settle timer with it", () => {
  /*
   * `pointerDown` cancelled `#raf` and cleared `#queue` but left `#wheelTimer` armed.
   * WHEEL_IDLE_MS after the last swipe event `#settleWheel` woke up, read `this.#turn` —
   * which by then was the drag's own state — and started a settle tween underneath a live
   * drag. Two writers, one fold: the frames alternated between the finger's position and
   * the tween's, which is a fold that shakes rather than one that moves, and the tween
   * could run to the end and fire `onCommit` with the pointer still down.
   *
   * Asserted as "no frames at all", because a held, motionless pointer is the one state in
   * which the controller has nothing whatever to say. Any frame here is a second writer.
   */
  const h = harness({ leaves: 20 });
  try {
    for (let i = 0; i < 5; i++) {
      h.fold.wheel(Math.round(60 * 0.85 ** i), 0, 400);
      h.advance(16);
    }
    h.fold.pointerDown({ x: SPREAD, y: SIZE.h }, SPREAD, 900);
    h.fold.pointerMove({ x: SPREAD - 200, y: SIZE.h - 40 }, SPREAD, 700);

    const before = h.frames.length;
    h.advance(600); // several times WHEEL_IDLE_MS, with the pointer held still
    assert.equal(
      h.frames.length,
      before,
      `${h.frames.length - before} frame(s) arrived under a motionless held drag`,
    );
    assert.deepEqual(h.commits, [], "and nothing may commit while the pointer is down");

    h.fold.pointerUp();
    h.advance(3000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1], "the drag itself still decides, on release");
});

// — cancelTurn ————————————————————————————————————————

test("cancelTurn stops a turn without committing it", () => {
  /*
   * `book.ts#goTo` reassigns the leaf and repaints. With a tween still running, that tween
   * reached p = 1 against the *new* spread and fired `onCommit`, which advanced the leaf
   * again — a jump to page 40 landing on 41. The owner had no way to say "that turn is
   * off", so this is the method that says it.
   */
  const h = harness({ leaves: 20 });
  try {
    h.fold.go(1);
    h.fold.go(1); // one running, one queued behind it
    h.advance(400);
    assert.ok(h.frames.length > 0, "the turn should be under way before it is cancelled");

    h.fold.cancelTurn();
    assert.equal(h.fold.turn, null, "the fold goes the moment it is cancelled");

    const after = h.frames.length;
    h.advance(6000);
    assert.equal(h.frames.length, after, "and its frame loop goes with it");
  } finally {
    h.restore();
  }
  assert.deepEqual(
    h.commits,
    [],
    "a cancelled turn did not happen — neither it nor the one queued behind it",
  );
});

test("cancelTurn takes a swipe's pending settle with it", () => {
  // No tween is running while a swipe drives the fold, only a timer — and that timer would
  // otherwise fire after the jump and commit onto the leaf the owner has just moved to,
  // which is the same off-by-one page wearing different clothes.
  const h = harness({ leaves: 20 });
  try {
    for (let i = 0; i < 5; i++) {
      h.fold.wheel(Math.round(60 * 0.85 ** i), 0, 400);
      h.advance(16);
    }
    h.fold.cancelTurn();
    assert.equal(h.fold.turn, null);
    h.advance(3000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, []);
});

test("cancelTurn leaves a live drag alone", () => {
  // A hand on the page outranks a programmatic jump, and `pointerUp` still has to decide
  // what the gesture meant. Clearing underneath it would leave a drag session driving a
  // fold nobody is drawing.
  const h = harness({ leaves: 20 });
  try {
    h.fold.pointerDown({ x: SPREAD, y: SIZE.h }, SPREAD, 900);
    h.fold.pointerMove({ x: SPREAD - 500, y: SIZE.h - 60 }, SPREAD, 400);
    const held = h.fold.turn;
    assert.ok(held && held.dragging, "the drag should own the fold");

    h.fold.cancelTurn();
    assert.deepEqual(h.fold.turn, held, "the drag keeps the page");

    h.fold.pointerUp();
    h.advance(3000);
  } finally {
    h.restore();
  }
  assert.deepEqual(h.commits, [1], "and the release still decides");
});

test("cancelTurn leaves a resting peel alone", () => {
  /*
   * A peel is emitted as a turn and is not one — the same distinction `go`, `wheel` and
   * `hover` each carry. Dropping it here would lower a corner under a cursor that has not
   * moved, and nothing would raise it again until the pointer left the radius and came
   * back, because a hover only fires when the pointer moves.
   */
  const h = harness({ leaves: 20 });
  try {
    h.fold.hover({ x: SPREAD, y: SIZE.h }, SPREAD);
    h.advance(300);
    h.fold.cancelTurn();
    assert.ok(h.fold.turn?.peel, "the corner stays up");
    assert.deepEqual(h.peels, ["rb"], "and the cursor is not told otherwise");
  } finally {
    h.restore();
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

/*
 * — continuity ——————————————————————————————————————————
 *
 * `npm run fold:continuity` is the instrument for this: it drives thirteen gestures on a stubbed
 * clock and asserts the fold's velocity across every phase handoff. These four are the same
 * invariants written where CI can see them, because the workflow runs `test` and does not run the
 * harness. They are the cheap versions on purpose — if one of them fails, the harness will say why.
 */

/** Creep the bottom-right corner over by `steps` moves of 4px, one per frame — no flick. */
function creep(h: ReturnType<typeof harness>, steps: number): number {
  h.fold.pointerDown({ x: SPREAD, y: SIZE.h }, SPREAD, 900);
  for (let i = 1; i <= steps; i++) {
    h.advance(16);
    h.fold.pointerMove({ x: SPREAD - i * 4, y: SIZE.h }, SPREAD, 900 - i * 4);
  }
  return h.frames[h.frames.length - 1].p;
}

test("a released drag that turns the page launches into the same drift as a keyed turn", () => {
  /*
   * This replaces "a released drag leaves at the speed the hand was moving", and reverses it on
   * purpose. That test held the settle to the hand's speed, so a slow let-go eased away from rest
   * — which is momentum, the "iceball". The reference product finishes a released turn with the
   * same `smoothstep(easeOutCirc)` it uses for a keyed one, over the full turn, from wherever the
   * corner was let go: the sheet is launched and then floats down. The reader asked for that
   * (2026-12-02), with the trade named: the fold no longer picks up the hand's velocity at the
   * release, only its position.
   *
   * 130 moves of 4px put the corner 520px over, p ≈ 0.41 of the 1280px sweep — past COMMIT_AT,
   * so this commits. 144ms into a 900ms drift is k = 0.16, where the curve is at 0.564 (worked in
   * the keyed-turn test above). The hand-speed curve it replaces opened at slope ≈ 0.3 for a
   * hand this slow and sat at 0.10 there.
   */
  const h = harness({ leaves: 20 });
  try {
    const from = creep(h, 130);
    assert.ok(from > 0.35, `the drag should be past the commit line, reached ${from.toFixed(3)}`);
    h.fold.pointerUp();
    h.advance(144);
    const covered = (h.frames[h.frames.length - 1].p - from) / (1 - from);
    assert.ok(covered >= 0.5, `144ms after release the sheet should be most of the way, covered ${(covered * 100).toFixed(1)}%`);
    h.advance(3000);
    assert.deepEqual(h.commits, [1]);
  } finally {
    h.restore();
  }
});

test("a release that springs back eases home the way the reference's does", () => {
  /*
   * The reference returns an uncommitted corner with `easeOutCirc` over 800ms of its 1000ms turn —
   * away fast, then a long ease home. Here that is 0.8 of `flipMs`, 720ms of the harness's 900.
   *
   * 40 moves of 4px is p ≈ 0.125, short of COMMIT_AT; the hand then rests past VELOCITY_IDLE_MS so
   * nothing reads as a flick. At k = 144/720 = 0.2, `√(1 − 0.8²)` = 0.6 of the way home, so p
   * should be at most 0.4 of where it was let go. The curve it replaces opened at the resting
   * hand's speed — zero — and was still at 0.93 of it.
   */
  const h = harness({ leaves: 20 });
  try {
    const from = creep(h, 40);
    h.advance(200);
    h.fold.pointerUp();
    h.advance(144);
    const left = h.frames[h.frames.length - 1].p / from;
    assert.ok(left <= 0.45, `144ms in, ${(left * 100).toFixed(0)}% of the lift was still there`);
    h.advance(616);
    assert.equal(h.fold.turn, null, "home within 0.8 of a turn");
    assert.deepEqual(h.commits, []);
  } finally {
    h.restore();
  }
});

test("a swipe that turns the page finishes with the same drift", () => {
  /*
   * The reader once reported that a click "flips very fast, it should match how it flips with
   * scroll". With the release matched to the reference, the swipe has to be too, or the mismatch
   * comes back the other way round. Four events of 40 over a 400 span put the fold at 0.4; the
   * settle starts WHEEL_IDLE_MS later, and 144ms into its 900ms drift it is at 0.564 of the
   * distance left. The zero-velocity curve it replaces was at 0.07.
   */
  const h = harness({ leaves: 20 });
  try {
    for (let i = 0; i < 4; i++) {
      h.fold.wheel(40, 0, 400);
      h.advance(16);
    }
    const from = h.frames[h.frames.length - 1].p;
    h.advance(112); // the idle timer fires and the settle is scheduled
    h.advance(144);
    const covered = (h.frames[h.frames.length - 1].p - from) / (1 - from);
    assert.ok(covered >= 0.5, `144ms into the settle it had covered ${(covered * 100).toFixed(1)}%`);
    h.advance(3000);
    assert.deepEqual(h.commits, [1]);
  } finally {
    h.restore();
  }
});

test("a turn commits once what is left of it is under a pixel, not after an invisible tail", () => {
  /*
   * `drift` lands flat to fourth order, so the last stretch of every turn moves the corner by
   * hundredths of a pixel a frame: nothing a screen can show, and nothing a reader is waiting on
   * — but the page counter, the hash and the next turn all wait for the commit. Run to the
   * clock, a 900ms turn sat ~110ms in that tail. So the tween ends when under a quarter of a
   * design pixel is left: `0.75(1 − k)⁴ · 1280 < 0.25` at k ≈ 0.873, about 786ms.
   */
  const h = harness();
  try {
    h.fold.go(1);
    h.advance(PAST_A_LONE_TURN);
    assert.equal(h.commits.length, 1);
    assert.ok(h.commitAt[0] < 860, `committed at ${h.commitAt[0]}ms of a 900ms turn`);
    const last = h.frames[h.frames.length - 1];
    assert.ok(Math.abs(last.px - -SIZE.w) < 1, `the corner was ${Math.abs(last.px + SIZE.w).toFixed(2)}px short`);
  } finally {
    h.restore();
  }
});

test("a slow drag is a drag, however small its steps", () => {
  /*
   * The slop test compared against the *previous* move rather than the press, so a gesture
   * advancing less than TAP_SLOP per event never counted as movement however far it travelled.
   * 200px of drag was classified as a tap, which threw the fold away and replayed the turn from
   * zero — emitted as `p → null → 0.06 → …`, a page that slams flat and starts again.
   */
  const h = harness({ leaves: 20 });
  try {
    h.fold.pointerDown({ x: SPREAD, y: SIZE.h }, SPREAD, 900);
    for (let i = 1; i <= 50; i++) {
      h.advance(16);
      h.fold.pointerMove({ x: SPREAD - i * 4, y: SIZE.h }, SPREAD, 900 - i * 4);
    }
    const before = h.frames[h.frames.length - 1].p;
    h.fold.pointerUp();
    // A tap would emit null and restart from flat; a drag settles from where it is.
    const after = h.frames[h.frames.length - 1].p;
    /*
     * 50 steps of 4px is 200px of travel, and a full turn sweeps `2w` = 1280px, so the fold
     * should be a shade over an eighth of the way across. `fold:continuity` reads the same
     * gesture as p = 0.156.
     */
    assert.ok(before > 0.12, `the drag should have travelled, reached ${before.toFixed(3)}`);
    assert.ok(
      Math.abs(after - before) < 0.05,
      `the fold jumped from ${before.toFixed(3)} to ${after.toFixed(3)} on release`,
    );
    h.advance(3000);
  } finally {
    h.restore();
  }
});

test("a flick that has already stopped does not commit", () => {
  /*
   * Velocity was only recomputed on a pointer *move*, so a finger held still generated no events
   * and the last estimate stood indefinitely. A fast drag stopped short of COMMIT_AT, held, and
   * released still committed — on the strength of a flick that had finished half a second earlier.
   */
  const h = harness({ leaves: 20 });
  try {
    h.fold.pointerDown({ x: SPREAD, y: SIZE.h }, SPREAD, 900);
    // Fast, but stopping short of the commit threshold.
    for (let i = 1; i <= 4; i++) {
      h.advance(16);
      h.fold.pointerMove({ x: SPREAD - i * 60, y: SIZE.h }, SPREAD, 900 - i * 60);
    }
    assert.ok(h.frames[h.frames.length - 1].p < 0.3, "should be short of COMMIT_AT");
    h.advance(500); // hand rests
    h.fold.pointerUp();
    h.advance(3000);
    assert.deepEqual(h.commits, [], "a rested hand should spring back, not commit");
  } finally {
    h.restore();
  }
});

test("a press on a lifted corner keeps the lift", () => {
  /*
   * Every mouse drag starts from a hover peel, and `pointerDown` used to emit null over it —
   * dropping the corner 58px in one frame before the first pixel of movement lifted it again.
   */
  const h = harness({ leaves: 20 });
  try {
    h.fold.hover({ x: SPREAD, y: SIZE.h }, SPREAD);
    h.advance(400);
    const lifted = h.frames[h.frames.length - 1];
    assert.ok(lifted.peel && lifted.p > 0, "the corner should be peeled");

    h.fold.pointerDown({ x: SPREAD, y: SIZE.h }, SPREAD, 900);
    const pressed = h.frames[h.frames.length - 1];
    assert.ok(
      Math.hypot(pressed.px - lifted.px, pressed.py - lifted.py) < 4,
      `the press moved the corner ${Math.hypot(pressed.px - lifted.px, pressed.py - lifted.py).toFixed(1)}px`,
    );
    h.fold.pointerUp();
    h.advance(3000);
  } finally {
    h.restore();
  }
});

test("grabbing the opposite corner mid-flight does not delete the flying sheet", () => {
  /*
   * A turn going the other way belongs to a different sheet, and this used to clear it: the fold
   * vanished from p ≈ 0.6 in a single frame, 784px of corner, and `onCommit` never ran — so the
   * page the reader was most of the way through turning was un-turned too. The sheet now finishes
   * and the press is queued behind it.
   */
  const h = harness({ leaves: 20 });
  try {
    h.fold.go(1);
    h.advance(300);
    const flying = h.frames[h.frames.length - 1];
    assert.ok(flying.p > 0.3 && flying.p < 1, `mid-flight, got p=${flying.p.toFixed(3)}`);

    h.fold.pointerDown({ x: 0, y: SIZE.h }, SPREAD, 0);
    const after = h.frames[h.frames.length - 1];
    assert.ok(
      after.dir === flying.dir && after.p >= flying.p,
      "the flying sheet should still be flying, in its own direction",
    );

    h.advance(3000);
    // It landed, and the queued press turned the page back.
    assert.deepEqual(h.commits, [1, -1]);
  } finally {
    h.restore();
  }
});

test("a right-to-left book can grab the cover, which the LTR leaf rule refuses", () => {
  /*
   * The precise failure `leafAt` exists to prevent.
   *
   * Reading forward in an RTL book folds a sheet bound on its *right* edge, which is
   * `dir < 0` in this module's geometry. The old reachability test was written as
   * `dir > 0 ? currentLeaf : currentLeaf - 1` — right for LTR and, on the cover of an RTL
   * book, `0 - 1 = -1`, so the first turn every reader of every RTL book makes was refused.
   *
   * Observed through `pointerDown` at the left corner, which is the same `#canTurn(-1)`
   * gate `go(-1)` uses and, unlike `go`, reports whether it took the gesture. Both halves
   * are asserted — that the LTR rule really refuses it, so this cannot pass for the wrong
   * reason, and that the hook allows it.
   */
  let leaf = 0;
  const shared = {
    size: SIZE,
    leafCount: () => 10,
    currentLeaf: () => leaf,
    onTurn: () => {},
    onCommit: () => {},
  };
  // The bottom-left corner: a `dir < 0` sheet, bound on the right.
  const grabLeft = (fold: FoldController) =>
    fold.pointerDown({ x: 0, y: SIZE.h }, SPREAD, 0);

  assert.equal(
    grabLeft(new FoldController(shared)),
    false,
    "the LTR rule should refuse a dir<0 grab at leaf 0",
  );

  const rtl = new FoldController({
    ...shared,
    // `readingDir` for an RTL book is `-dir`, so a dir<0 fold moves leaf `currentLeaf`.
    leafAt: (dir: Direction) => (-dir > 0 ? leaf : leaf - 1),
  });
  assert.equal(grabLeft(rtl), true, "an RTL book must be able to open its cover");

  // And the far end still refuses, so the hook mirrored the bounds rather than removing
  // them — a book that turns for ever is not an improvement on one that will not.
  leaf = 10;
  const atEnd = new FoldController({
    ...shared,
    leafAt: (dir: Direction) => (-dir > 0 ? leaf : leaf - 1),
  });
  assert.equal(grabLeft(atEnd), false, "an RTL book must stop at the back cover");
  assert.equal(
    atEnd.pointerDown({ x: SPREAD, y: SIZE.h }, SPREAD, 0),
    true,
    "and must still be able to turn back",
  );
});
