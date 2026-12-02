/**
 * Does the fold ever jump?
 *
 *   npm run fold:continuity                        the working tree
 *   npm run fold:continuity -- --ref HEAD          a git revision, extracted and driven alone
 *   npm run fold:continuity -- --both              HEAD then the tree; exits on the tree
 *   npm run fold:continuity -- --both --against v1  compare against something other than HEAD
 *   npm run fold:continuity -- --from <dir>        a candidate controller.ts + geometry.ts
 *   npm run fold:continuity -- --calibrate         the populations behind every threshold
 *   npm run fold:continuity -- --scenario flick    one scenario
 *   npm run fold:continuity -- --trace --scenario flick    every frame of it
 *
 * "Not smooth" has meant a discontinuity in the transform every single time it has been
 * chased in this repo, and never a slow frame. That distinction is not a preference; it is
 * what the two instruments that came before this one got wrong. A CDP trace read 59.6fps
 * on a fold a screencast read as 27, because encoding a repainting DPR-2 WebGL canvas
 * costs more than encoding a 2D one — the capture was measuring itself. Two multi-day
 * investigations before that died on dev-server main-thread tasks read as renderer stalls.
 * And the stored trajectory comparison in `.perf/curl-motion/*.series.json` turned out to
 * hold 12 samples per run against the reference's 18–22, with non-monotone reversals on
 * both sides, which cannot support a claim about shape at all.
 *
 * So this measures nothing through a browser. `controller.ts` is pure TypeScript — it
 * takes numbers, emits numbers, and asks the platform only for `performance.now()`,
 * `requestAnimationFrame` and `setTimeout`. All three are stubbed here, the pointer stream
 * is synthetic, and the whole suite runs in about a second with no renderer, no compositor
 * and no encoder anywhere in the loop. Nothing it reports can be an artefact of the
 * instrument's own cost, because the instrument has none.
 *
 * **What is measured.** Not the emitted stream — the *grid*. Every emission is resampled
 * onto a fixed 16ms frame, keeping the last state emitted within each, because that is
 * literally what a reader sees: a renderer draws the newest state once per animation
 * frame, and two states emitted inside one frame are one picture. A frame with no fold
 * counts as the corner sitting at its home position, since that is where the sheet is when
 * nothing is folded. On that grid the harness computes, for the fold corner:
 *
 *   step    px moved since the previous frame
 *   v       step / 16, in px/ms
 *   Δv      |v − v_previous|, the frame-to-frame change in velocity
 *
 * and asserts on Δv **at phase boundaries** — the frames where the fold changes hands.
 * Four authors drive the corner: `none` (no fold), `peel` (a corner lifted under the
 * cursor), `hand` (a pointer or a wheel positioning it) and `engine` (a settle tween); the
 * pivot the sheet bends around counts as part of the identity, so moving between corners is
 * a handoff too. A handoff is smooth exactly when the incoming author picks up the velocity
 * the outgoing one left. The size of that mismatch is the defect.
 *
 * **The release, since 2026-12-02.** A hand letting go to the engine is a handoff like any other
 * and was asserted like one, because every settle used to open at the hand's speed. It no longer
 * does: a release now finishes the way the reference product's does — a sheet that turns is
 * launched into `drift` for a full turn, one going home runs `easeOutCirc` — whatever the hand
 * was doing, and the reader asked for exactly that with the trade named (see `#release` in
 * `controller.ts`). So that one seam, a `hand` phase followed by an `engine` one, is reported in
 * its own `Δv rel` column and kept out of `Δv bound`. Position at the release is still asserted
 * through `jump`, and every other handoff — a sheet caught in flight, a peel taken by a press, a
 * pivot change — is still held to the limit below.
 *
 * A drag's *interior* is deliberately not part of the noise floor: a reader's hand may
 * accelerate as hard as it likes and the fold must follow, so frame-to-frame change under
 * `hand` is not a defect and is not evidence about one. Every drag here therefore holds one
 * velocity for its last frames and lifts the finger in the same frame as its final move, so
 * that what is measured at the release is the handoff and nothing else.
 *
 * Three further quantities, because not every discontinuity is a velocity step:
 *
 *   jump    how far the corner was from its home when a fold was reported gone without
 *           having arrived. Measured on the *emission* stream rather than the grid, because
 *           `emit(null)` is a claim about state and stands whether or not something paints
 *           over it in the same frame — see `vanishings`.
 *   stall   the longest run of engine-driven frames on which the corner does not move. A
 *           tween is the one author with no excuse to stand still. `dwell` beside it is the
 *           same thing without that gate: everything a reader would call the page hanging,
 *           reported but not asserted, because part of it is structural.
 *   arc     the corner's lift against `arcY`, the one function in the codebase that says
 *           how high a corner is at progress p. Asserted only where no finger was involved,
 *           since a fold under a finger is at the finger. This is the defect a reader
 *           describes as "the button feels different from the drag".
 *
 * **Thresholds.** Every one is placed between two measured populations and both numbers are
 * written beside the constant, in the register `PAGE_VARIANCE` in `curl-live.mjs` and the
 * tolerance in `curl-mirror.mjs` set. Run `--calibrate` to reprint them from whatever is
 * being measured. No threshold here was moved to make a scenario pass, and the one that is
 * uncomfortably tight says so at the constant rather than being widened.
 *
 * **What it costs to be wrong about this.** On unmodified HEAD twelve of the thirteen
 * scenarios fail, which is the point — a continuity harness that passed on code with six
 * known discontinuities would be worthless, and `--ref HEAD` is how that stays checked.
 * Failing HEAD is not on its own proof of anything, though: a harness that failed
 * everything would also fail HEAD. `--from` is the other half, and the discrimination it
 * showed is recorded at that flag.
 *
 * **The baseline.** `--ref` extracts `controller.ts` and `geometry.ts` from a git revision
 * into a temp directory outside the repo and drives that copy instead, so the numbers for
 * unmodified HEAD stay available while the file is being rewritten underneath. The pair is
 * extracted together on purpose: the controller's arc comes from its own geometry, and
 * pairing a revision's controller with today's `arcY` would measure a difference that
 * never shipped.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { has, arg } from "./curl-harness.mjs";

/* — the fixture ————————————————————————————————————————— */

/** The page the viewer ships: `book.ts` builds its controller with these. */
const SIZE = { w: 640, h: 900 };
/** Spread mode — two pages wide, so the outer corners are at x=0 and x=1280. */
const BOOK_W = SIZE.w * 2;
/**
 * `book.ts` passes 640. Not the controller's own 900ms default, because the defect sizes
 * scale with the tween's duration and the only ones worth knowing are the shipped ones —
 * the audit's figures reproduce at 640 and not at 900.
 */
const FLIP_MS = 640;
const FRAME_MS = 16;
/** Total corner travel for a full turn: `cornerX` sweeps 2w. */
const SWEEP = 2 * SIZE.w;

/**
 * Below this a frame counts as not having moved.
 *
 * A twentieth of a design pixel. Well under anything a renderer can put on screen at any
 * device ratio, and well under the 0.10px the last frame of a 640ms ease-out covers, so the
 * natural near-stop at the end of every turn does not register as a stall.
 */
const STILL_PX = 0.05;

/**
 * Node's own clock and frame plumbing, captured once.
 *
 * Once, not once per driver, and that is not tidiness either. Each scenario installs its own
 * stubs and tears them down; a driver that captured "the current `performance.now`" would
 * capture the *previous scenario's stub*, and restore a dead clock reading zero. Nothing in
 * this file reads the clock between scenarios, so it would never have shown — until
 * something did.
 */
const PLATFORM = {
  performance: globalThis.performance,
  now: globalThis.performance?.now?.bind(globalThis.performance),
  raf: globalThis.requestAnimationFrame,
  caf: globalThis.cancelAnimationFrame,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
};

/* — thresholds ————————————————————————————————————————— */

/**
 * How much the corner's velocity may change, in px/ms, across a frame where the fold
 * changes hands.
 *
 * Between two measured populations, and this is the tightest of the four, so the numbers
 * matter more here than anywhere else in the file.
 *
 * *Smooth*, the noise floor: frame-to-frame Δv inside a single machine-driven phase — a
 * settle tween or a peel tween, one author, one pivot, no handoff anywhere in the window.
 * 333 samples across the suite. Median 0.14, p95 0.62, **max 1.39**. That maximum is the
 * ease-out's own shape at its most violent: a release whose duration hits the 200ms floor
 * while 80% of the page is still to cross, decelerating 1.39 px/ms per frame. It is the
 * product's chosen curve — fitted to the reference product, see `EASE_OUT_POWER` — so by
 * construction it is what smooth looks like here.
 *
 * *Broken*, at the handoffs: ten of the twelve scenarios' boundary Δv on unmodified HEAD,
 * from **2.31** (a corner creeping at 0.05 px/ms released into a 2.36 px/ms reversal) up to
 * 55.12 (a peel handed from one corner to the other). Second smallest is 3.70.
 *
 * 1.8 sits between 1.39 and 2.31, as near the middle in log terms as the two allow —
 * 1.29× above the floor, 1.28× below the smallest defect. That is a narrower margin than
 * this repo's other thresholds enjoy and the reason is worth knowing: the engine's own
 * hardest deceleration and the gentlest of the handoff faults are genuinely close in
 * absolute terms. Nine of the ten faults clear the floor by 2.7× or more; only
 * `spring-back` is near it. If a future change to the tween raises the floor, this number
 * moves *with the measured floor* and both figures get rewritten — not nudged to keep a
 * scenario green.
 *
 * A frame-time budget would have found none of these: every one of them is drawn on time.
 */
const VELOCITY_STEP = 1.8;

/**
 * How far the corner may be displaced, in px, by a fold that disappeared without arriving.
 *
 * Two populations, three orders of magnitude apart. A fold that ends *correctly* is at its
 * home corner when it says so: a spring-back's last frame leaves the corner **0.08px** from
 * home and a peel's retract leaves it **0.01px** away, because both animate all the way
 * down before reporting no fold. A fold that is *deleted* is wherever it happened to be:
 * **58.30px** for a lifted corner dropped by the press that was reaching for it, **200px**
 * for 200px of careful dragging thrown away as a tap, **792px** for a sheet at p = 0.62
 * removed because the reader touched the opposite corner.
 *
 * 4px is fifty times the correct endings and fourteen times below the smallest deletion. At
 * page scale — 900 design units tall — it is not a distance a reader could see.
 */
const JUMP_PX = 4;

/**
 * How long, in ms, a settle tween may leave the corner motionless.
 *
 * The cleanest separation in the file, because one population is exactly zero. Across all
 * twelve scenarios and every settle in them, there is not one pair of consecutive
 * engine-driven frames on which the corner fails to move — the ease-out's slowest frame,
 * its last, still covers about 0.10px, twice `STILL_PX`. Against that: **368ms** on a
 * trackpad swipe that overran, where the settle is handed `from === to === 1` and dutifully
 * animates a sheet that has already arrived from itself to itself.
 *
 * 48ms is three frames. A reader can see three dropped frames; they cannot see one, and one
 * is all the floor would need to move by for a rounding change somewhere to matter.
 *
 * The swipe's other 128ms of hanging is not in this population and not asserted on: the
 * fold waits `WHEEL_IDLE_MS` after the last wheel event because that deadline is how the
 * controller learns the gesture is over. It shows up in the `dwell` column, which is the
 * whole 496ms a reader would actually complain about.
 */
const STALL_MS = 48;

/**
 * How far, in px, a machine-driven turn's corner may sit from the arc `arcY` draws.
 *
 * Asserted only where nothing was touching the fold — see `POINTER_FREE`. A corner under a
 * finger is at the finger, and a reader dragging straight along the bottom edge is supposed
 * to get no lift at all; measuring that against an arc would report the reader as a defect.
 *
 * The two populations are the two ways this codebase positions an untouched corner. A
 * trackpad swipe sets `py` by calling `arcY` and lands **0.00px** from it over 28 frames.
 * A settle tween interpolates `startY + (arcY(p) − startY) · e`, which multiplies the
 * height by the eased progress as well as the progress itself, and lands **11.33px** away
 * on a wheel settle and **36.95px** away on a button press — where the arc peaks at 37.1px
 * of lift at p = 0.65 instead of 64px at p = 0.50, so the button and the swipe draw
 * different shapes for the same sheet.
 *
 * 2px is a sixth of the smallest disagreement and, at a 900-unit page, under a quarter of a
 * percent of the height. The reference population is exact rather than merely small because
 * it *is* `arcY` — which is the point: there is one arc in this codebase and one of the two
 * paths draws it.
 */
const ARC_PX = 2;

/* — loading a controller ————————————————————————————————— */

/**
 * The fold engine, either from the working tree or from a git revision.
 *
 * `controller.ts` and `geometry.ts` are the whole dependency closure — the controller
 * imports the geometry and the geometry imports nothing — so a revision can be driven by
 * writing exactly two files somewhere `tsx` can reach and importing the controller from
 * there. The temp directory is keyed by the resolved sha so a second run reuses it, and it
 * is outside the repo so `npm run typecheck` never sees a second copy of the package.
 */
async function load(ref) {
  const from = arg("--from", null);
  if (from && !ref) {
    /*
     * A directory holding a candidate `controller.ts` and `geometry.ts`.
     *
     * For trying a fix before it exists in the tree, and for the one thing a harness like
     * this cannot demonstrate about itself any other way. Failing on unmodified HEAD proves
     * it is not vacuous; it does not prove it discriminates, because a harness that failed
     * everything unconditionally would also fail HEAD. Pointing it at a copy with one defect
     * repaired, and watching one column go green while the others stay red, does.
     *
     * Done once, and recorded here because the result is the harness's own credential. Two
     * surgical edits on a copy of HEAD: the tween drawing `arcY` directly for a turn that
     * starts from rest, and `#settleWheel` committing outright instead of animating a sheet
     * from p = 1 to p = 1. `button-vs-drag` went from 36.9px off the arc to 0.00, and
     * `wheel-overrun` from a 368ms motionless tween to none — while the other eleven
     * scenarios reported Δv, jump and stall figures identical to the digit. The instrument
     * moves when the defect it names is the one repaired, and not otherwise.
     */
    const controller = await import(join(from, "controller.ts"));
    const geometry = await import(join(from, "geometry.ts"));
    return { ...controller, ...geometry, label: `${from}` };
  }
  if (!ref) {
    const controller = await import("../packages/fold/src/controller.ts");
    const geometry = await import("../packages/fold/src/geometry.ts");
    return { ...controller, ...geometry, label: "working tree" };
  }

  const git = (...args) =>
    execFileSync("git", args, { cwd: new URL("..", import.meta.url).pathname, encoding: "utf8" });
  const sha = git("rev-parse", ref).trim();
  const dir = join(tmpdir(), "flipbook-fold-continuity", sha.slice(0, 12));
  mkdirSync(dir, { recursive: true });
  for (const file of ["controller.ts", "geometry.ts"]) {
    writeFileSync(join(dir, file), git("show", `${sha}:packages/fold/src/${file}`));
  }
  const controller = await import(join(dir, "controller.ts"));
  const geometry = await import(join(dir, "geometry.ts"));
  return { ...controller, ...geometry, label: `${ref} (${sha.slice(0, 8)})` };
}

/* — the driver ————————————————————————————————————————— */

/**
 * A controller on a clock we own, sampled once per frame.
 *
 * Two traps are closed here explicitly, because this repo has twice shipped a harness that
 * was green while testing nothing.
 *
 * `cancelAnimationFrame` really cancels. As a no-op it lets a tween the controller has
 * thrown away keep painting, which is indistinguishable from a clean handoff — so a
 * harness with a no-op cancel cannot see two loops fighting over one `#turn`, and cannot
 * see a cancel that was never issued either.
 *
 * The frame callback is handed the *stubbed* clock. `#settle` takes `t0` from
 * `performance.now()` and its `step(now)` divides `now − t0` by the duration; a stub that
 * passed `Date.now()` there hands the tween a `now` some 1.7 trillion ms past `t0`, so
 * every tween completes on its first frame and no test in the file has ever seen a turn in
 * flight. Both clocks read from `clock.now`, and `performance.now` is the one the
 * controller actually calls — checked, not assumed.
 */
function driver(fold_, { leaf = 6, leaves = 20, flipMs = FLIP_MS } = {}) {
  const { FoldController, cornerX, arcY } = fold_;
  const clock = { now: 0 };
  let pending = [];
  const timers = [];
  let nextFrame = 1;
  let nextTimer = 1;

  globalThis.performance = { ...PLATFORM.performance, now: () => clock.now };
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextFrame++;
    pending.push({ id, cb });
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    const at = pending.findIndex((frame) => frame.id === id);
    if (at >= 0) pending.splice(at, 1);
  };
  globalThis.setTimeout = (fn, ms = 0) => {
    const id = nextTimer++;
    timers.push({ id, at: clock.now + ms, fn });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const at = timers.findIndex((timer) => timer.id === id);
    if (at >= 0) timers.splice(at, 1);
  };

  /** The newest state emitted, which is what a renderer would draw next. */
  let latest = null;
  let committedThisFrame = 0;
  let label = "rest";
  /** Where the corner rests when nothing is folded, for the sheet last seen moving. */
  let restDir = 1;
  let restCornerY = SIZE.h;
  let down = false;
  const grid = [];
  const commits = [];
  /**
   * Every emission, as well as the grid.
   *
   * The grid is what a reader sees and the right place to measure motion, but it cannot
   * answer one question the controller's contract cares about: `emit(null)` means "there is
   * no fold", and a null emitted in the middle of a gesture is a discontinuity in the
   * *state*, whether or not a later emission in the same frame paints over it. The tap path
   * emits `0.156 → null → 0.060` inside a single frame; only the last of those reaches the
   * grid, and the null in the middle is still the sheet having been dropped.
   */
  const emissions = [];

  const fold = new FoldController({
    size: SIZE,
    leafCount: () => leaves,
    currentLeaf: () => leaf,
    flipMs: () => flipMs,
    onTurn: (turn) => {
      latest = turn ? { ...turn } : null;
      emissions.push({ t: clock.now, label, down, turn: latest, committed: false });
    },
    onCommit: (dir) => {
      committedThisFrame = dir;
      commits.push({ t: clock.now, dir });
      if (emissions.length) emissions[emissions.length - 1].committed = true;
      leaf = Math.max(0, Math.min(leaves, leaf + dir));
    },
  });

  const sample = () => {
    if (latest) {
      restDir = latest.dir;
      restCornerY = latest.cornerY;
    }
    const author = !latest ? "none" : latest.peel ? "peel" : latest.dragging ? "hand" : "engine";
    grid.push({
      t: clock.now,
      label,
      author,
      dir: restDir,
      committed: committedThisFrame !== 0,
      down,
      p: latest ? latest.p : null,
      cornerY: restCornerY,
      x: latest ? latest.px : cornerX(0, restDir, SIZE),
      y: latest ? latest.py : restCornerY,
    });
    committedThisFrame = 0;
  };

  /**
   * One frame: timers, then the frame's input, then the animation callbacks.
   *
   * The callbacks are run by *id* out of the live `pending` list rather than out of a
   * detached copy of it, and that is not a style preference. A copy makes
   * `cancelAnimationFrame` unable to stop a callback already snapshotted for this frame,
   * which is the no-op-cancel trap wearing different clothes: the two places the controller
   * cancels one loop from inside another — `#settle` dropping a peel, `#stopTween` taking
   * over from a tween — would both let the cancelled loop paint one more frame, and a fold
   * handed cleanly between loops would be indistinguishable from two loops fighting.
   * Browsers do honour a cancel issued during the rendering phase, so this does too.
   *
   * A callback registered *by* a callback runs on the next frame: its id is not in this
   * frame's snapshot. A callback registered by the frame's input event runs in this frame,
   * because the snapshot is taken after the input — which is what a browser does, input
   * being processed before the rendering steps of the same frame.
   */
  const step = (input) => {
    clock.now += FRAME_MS;
    for (const timer of timers.filter((t) => t.at <= clock.now)) {
      const at = timers.indexOf(timer);
      if (at >= 0) timers.splice(at, 1);
      timer.fn();
    }
    if (input) input();
    for (const id of pending.map((frame) => frame.id)) {
      const at = pending.findIndex((frame) => frame.id === id);
      if (at < 0) continue;
      const [frame] = pending.splice(at, 1);
      frame.cb(clock.now);
    }
    sample();
  };

  return {
    fold,
    grid,
    emissions,
    commits,
    arcY,
    cornerX,
    /** Name the phase the next frames belong to; it only labels the report. */
    phase(name) {
      label = name;
    },
    /** One frame, optionally delivering one input event in it. */
    frame(input) {
      step(input);
    },
    frames(n, input) {
      for (let i = 0; i < n; i++) step(input ? () => input(i) : undefined);
    },
    /** Frames until nothing is scheduled, so a scenario never hard-codes a duration. */
    settle(cap = 300) {
      for (let i = 0; i < cap; i++) {
        if (!pending.length && !timers.length && !latest) return;
        step();
      }
    },
    press(x, y) {
      down = true;
      step(() => fold.pointerDown({ x, y }, BOOK_W, x));
    },
    move(x, y) {
      step(() => fold.pointerMove({ x, y }, BOOK_W, x));
    },
    up() {
      down = false;
      step(() => fold.pointerUp());
    },
    /**
     * The finger's last move and its lift, in one frame.
     *
     * Which is what lifting a moving finger delivers: the final `pointermove` and the
     * `pointerup` arrive in the same input batch. Splitting them across two frames inserts
     * one frame on which the corner does not advance — real if the finger truly stopped
     * first, but here an artefact of the harness, and it hides the handoff being measured
     * behind a 16ms hitch of the harness's own making. Where the finger genuinely was still
     * before letting go, the scenario says so by calling `up` on its own.
     */
    releaseAt(x, y) {
      down = false;
      step(() => {
        fold.pointerMove({ x, y }, BOOK_W, x);
        fold.pointerUp();
      });
    },
    hover(x, y) {
      step(() => fold.hover({ x, y }, BOOK_W));
    },
    wheel(deltaX, span) {
      step(() => fold.wheel(deltaX, 0, span));
    },
    restore() {
      globalThis.performance = PLATFORM.performance;
      globalThis.requestAnimationFrame = PLATFORM.raf;
      globalThis.cancelAnimationFrame = PLATFORM.caf;
      globalThis.setTimeout = PLATFORM.setTimeout;
      globalThis.clearTimeout = PLATFORM.clearTimeout;
    },
  };
}

/* — the measurement ————————————————————————————————————— */

/**
 * Break the grid into segments, one per sheet.
 *
 * A commit ends a segment, and the committing frame is dropped rather than kept — which is
 * not tidiness, it is the difference between an instrument that measures folds and one that
 * measures its own bookkeeping. `#settle` emits null and then calls `onCommit` in the same
 * frame, so the committing frame reads as the corner having travelled from the far edge
 * back to its home corner: 1280px in 16ms, 80 px/ms, on every single turn. The first
 * version of this file duly reported 80 px/ms as the worst boundary in every scenario that
 * turned a page — a constant, and therefore not a measurement. The sheet has arrived and
 * the spread has been repainted; nothing folded moved.
 *
 * A change of direction between two frames ends a segment too — a right-hand sheet in
 * flight and a left-hand sheet being grabbed are two objects, and the 640px between their
 * home corners is not a discontinuity in either.
 *
 * Note which side of a null run that break falls on. A null carries the direction of the
 * sheet last seen moving, so a fold deleted mid-flight keeps its nulls in the *outgoing*
 * segment — which is the whole point, since that deletion is the defect.
 */
function segments(grid) {
  const out = [];
  let current = [];
  for (const row of grid) {
    if (row.committed) {
      out.push(current);
      current = [];
      continue;
    }
    if (current.length && row.dir !== current[current.length - 1].dir) {
      out.push(current);
      current = [];
    }
    current.push(row);
  }
  out.push(current);
  return out.filter((segment) => segment.length > 1);
}

/**
 * Per-frame corner kinematics, and where each number's authorship changes.
 *
 * `v[i]` is the velocity over the step into frame `i`, so it has two authors: the one
 * driving frame `i−1` and the one driving frame `i`. `Δv[i]` compares two such steps and
 * therefore spans three frames. It is interior only when all three were driven by the same
 * author *about the same pivot*; anything else is a boundary, and a boundary is where this
 * file's assertion lives.
 *
 * The pivot is half of that test and it is not decoration. `cornerY` says which corner the
 * sheet bends around, and the peel carries its progress from one corner to another while
 * the author stays `peel` throughout — so on author alone the largest single-frame jump in
 * the whole suite, 882px of it, was filed as interior noise and quietly raised the floor
 * it was supposed to be measured against. A change of pivot is a change of phase.
 */
function kinematics(segment) {
  const phaseOf = (row) => `${row.author}@${row.cornerY}`;
  const steps = [];
  for (let i = 1; i < segment.length; i++) {
    const a = segment[i - 1];
    const b = segment[i];
    const step = Math.hypot(b.x - a.x, b.y - a.y);
    steps.push({
      i,
      from: a,
      to: b,
      step,
      v: step / FRAME_MS,
      /**
       * Motionless while a tween owns the corner.
       *
       * Gated on `engine` at both ends, and the two authors excluded are excluded for
       * reasons, not for convenience. A pointer holding still is a reader holding still. A
       * swipe's fold waits `WHEEL_IDLE_MS` after the last event because that deadline is
       * how the controller learns the gesture ended — structural, and it shows up in the
       * `dwell` column instead. A tween is the one author with no excuse: it was handed a
       * from, a to and a duration, and standing still is not on the list.
       */
      stalled: step < STILL_PX && a.author === "engine" && b.author === "engine",
      /**
       * Motionless with a fold on screen and nobody touching it.
       *
       * Reported rather than asserted. This is the quantity a reader would describe — "the
       * page just sat there" — and it includes the swipe's idle deadline, so it is not
       * separable into two populations. `stalled` is the part that is.
       */
      dwelt:
        step < STILL_PX &&
        a.author !== "none" &&
        b.author !== "none" &&
        a.author !== "peel" &&
        b.author !== "peel" &&
        !a.down &&
        !b.down,
    });
  }

  const deltas = [];
  for (let i = 1; i < steps.length; i++) {
    const previous = steps[i - 1];
    const next = steps[i];
    const phases = new Set([previous.from, previous.to, next.to].map(phaseOf));
    deltas.push({
      at: next.to,
      from: previous,
      to: next,
      dv: Math.abs(next.v - previous.v),
      interior: phases.size === 1,
      /**
       * A hand letting go to the engine. Reported, not asserted — see "The release" above.
       */
      release: previous.from.author === "hand" && next.to.author === "engine",
      /** Named for the report: which handoff this Δv straddles. */
      handoff: [previous.from, previous.to, next.to].map(phaseOf).join("→"),
    });
  }

  return { steps, deltas };
}

/** The longest motionless run, in ms, under a named gate. */
function longestStill(steps, gate) {
  let worst = { ms: 0, at: null };
  let run = 0;
  for (const step of steps) {
    if (!step[gate]) {
      run = 0;
      continue;
    }
    run += FRAME_MS;
    if (run > worst.ms) worst = { ms: run, at: step.to };
  }
  return worst;
}

/**
 * Folds that were deleted rather than finished.
 *
 * Measured on the emission stream, not the grid, and the difference is the whole reason
 * both exist. `emit(null)` is the controller saying the book is at rest, so the sheet is
 * back at its home corner — however far away from there it was a moment ago. When that
 * happens at the end of a turn it is the truth: the sheet has arrived and `onCommit` fires
 * in the same breath. When it happens anywhere else the sheet has been deleted, and the
 * distance from where it was to where it now is, is the size of what the reader loses.
 *
 * The grid cannot see all of these. The tap path emits null and then schedules a tween
 * whose first frame lands in the same frame, so the null is overwritten before anything
 * paints — invisible on the grid, and still a fold that was thrown away.
 */
function vanishings(emissions, cornerX) {
  const out = [];
  for (let i = 1; i < emissions.length; i++) {
    const gone = emissions[i];
    const was = emissions[i - 1].turn;
    if (gone.turn !== null || gone.committed || !was) continue;
    const home = { x: cornerX(0, was.dir, SIZE), y: was.cornerY };
    out.push({
      px: Math.hypot(was.px - home.x, was.py - home.y),
      p: was.p,
      peel: was.peel,
      label: gone.label,
    });
  }
  return out;
}

/**
 * How far the corner's lift sits from the arc the geometry module draws.
 *
 * `arcY` is the reference rather than a second captured trajectory, and that is a choice
 * worth defending. It is the single function in the codebase that answers "how high is the
 * corner at progress p" — `geometry.ts` documents it as what a real page does, and the
 * wheel path calls it directly for every frame it drives. So a turn that disagrees with it
 * is not merely different from another turn; it is drawing a shape nothing in this codebase
 * claims to draw. `cornerX`'s own docstring says programmatic turns "synthesise a drag so
 * they run through the exact same path as a real one — there is no second code path to keep
 * in sync", which is the invariant measured here.
 *
 * Split by author, because only some frames are the arc's business. A fold under a finger
 * is wherever the finger is, and a reader dragging straight along the bottom edge is
 * *supposed* to get no lift at all — measuring that against `arcY` would report the reader
 * as a defect. Frames nothing was touching have no such excuse: their height came from
 * progress alone, so progress alone should determine it.
 *
 * Sampled above p = 0.02 and below 0.98 only. The arc is zero at both ends, so a percent
 * either side of a handoff carries no information about its shape.
 */
function arcError(segment, arcY) {
  const blank = () => ({ px: 0, p: 0, n: 0, lift: 0, wanted: 0, peak: { lift: 0, p: 0 } });
  const buckets = { engine: blank(), hand: blank() };
  for (const row of segment) {
    const bucket = buckets[row.author];
    if (!bucket || row.p === null || row.p < 0.02 || row.p > 0.98) continue;
    const lift = Math.abs(row.y - row.cornerY);
    const wanted = Math.abs(arcY(row.p, row.cornerY) - row.cornerY);
    bucket.n += 1;
    if (Math.abs(lift - wanted) > bucket.px) {
      bucket.px = Math.abs(lift - wanted);
      bucket.p = row.p;
      bucket.lift = lift;
      bucket.wanted = wanted;
    }
    if (lift > bucket.peak.lift) bucket.peak = { lift, p: row.p };
  }
  return buckets;
}

/* — scenarios ————————————————————————————————————————— */

/**
 * A drag delivered one move per frame, at a stated velocity in px/ms.
 *
 * The last `hold` frames run at a single constant velocity, which is what makes the
 * release measurable: with the hand's own Δv at zero going in, whatever Δv appears at the
 * handoff belongs entirely to the engine's choice of starting speed.
 */
function dragLeft(d, { from, frames, pxPerFrame, y = SIZE.h }) {
  const at = (x) => (typeof y === "function" ? y(x) : y);
  let x = from;
  for (let i = 0; i < frames; i++) {
    x -= pxPerFrame;
    const here = x;
    d.move(here, at(here));
  }
  /** Lift the finger without letting it come to a stop first. */
  return {
    x,
    release() {
      const here = x - pxPerFrame;
      d.releaseAt(here, at(here));
    },
  };
}

const SCENARIOS = {
  /**
   * 1 — the finger nearly stops, and the release is not a flick.
   *
   * A slow drag past the commit threshold, then twelve frames at 0.05 px/ms so the
   * smoothed velocity estimate has converged onto a hand that has stopped. The reader has
   * placed the corner deliberately and let go; the sheet should leave at the speed it was
   * already going.
   */
  "slow-release"(d) {
    d.phase("press");
    d.press(BOOK_W, SIZE.h);
    d.phase("drag");
    const { x } = dragLeft(d, { from: BOOK_W, frames: 25, pxPerFrame: 16 });
    d.phase("nearly-stopped");
    const crawl = dragLeft(d, { from: x, frames: 12, pxPerFrame: 0.8 });
    d.phase("release");
    crawl.release();
    d.phase("settle");
    d.settle();
  },

  /**
   * 2 — a hard flick, thrown most of the way across.
   *
   * 8 px/ms for eight frames, which is a real flick and reaches p = 0.80. The release
   * duration floors at 200ms, so the tween's opening speed is set by how little travel is
   * left — and the harder the flick, the less that is.
   */
  flick(d) {
    d.phase("press");
    d.press(BOOK_W, SIZE.h);
    d.phase("flick");
    const flung = dragLeft(d, { from: BOOK_W, frames: 7, pxPerFrame: 8 * FRAME_MS });
    d.phase("release");
    flung.release();
    d.phase("settle");
    d.settle();
  },

  /**
   * 3 — a slow drag in small increments, 200px of it.
   *
   * Every move is 4px, under `TAP_SLOP`. A reader placing a corner carefully moves like
   * this, and 200px is a third of the page: whatever this is, it is not a tap.
   */
  "creeping-drag"(d) {
    d.phase("press");
    d.press(BOOK_W, SIZE.h);
    d.phase("creep");
    dragLeft(d, { from: BOOK_W, frames: 50, pxPerFrame: 4 });
    // `up` on its own frame rather than coalesced: a reader placing a corner this carefully
    // has stopped before letting go, and the harness should not invent a final flick.
    d.phase("release");
    d.up();
    d.phase("settle");
    d.settle();
  },

  /**
   * 4 — the corner is already lifted when the press lands.
   *
   * Which is the normal case, not an edge one: the peel exists so that the corner rises to
   * meet the cursor that is about to grab it, so every deliberate drag on a mouse starts
   * from a lifted corner. Then one pixel of finger movement.
   */
  "peel-to-press"(d) {
    d.phase("hover");
    d.hover(BOOK_W - 20, SIZE.h - 20);
    d.frames(14, () => d.fold.hover({ x: BOOK_W - 20, y: SIZE.h - 20 }, BOOK_W));
    d.phase("press");
    d.press(BOOK_W - 20, SIZE.h - 20);
    d.phase("first-move");
    d.move(BOOK_W - 21, SIZE.h - 20);
    d.phase("drag");
    const pulled = dragLeft(d, { from: BOOK_W - 21, frames: 20, pxPerFrame: 12, y: SIZE.h - 20 });
    d.phase("release");
    pulled.release();
    d.phase("settle");
    d.settle();
  },

  /**
   * 5 — dragged, held still, released short of the threshold.
   *
   * 500ms with the pointer down and no move events, which is what a stationary finger
   * actually delivers: browsers do not send `pointermove` for a finger that is not moving.
   * The reader has pulled the corner a little way, thought about it, and let go without
   * committing. It must spring back.
   */
  "hold-then-release"(d) {
    d.phase("press");
    d.press(BOOK_W, SIZE.h);
    d.phase("drag");
    // Two frames only: p = 0.2, which is *below* COMMIT_AT. A drag that had gone past the
    // threshold would be right to commit and would prove nothing.
    dragLeft(d, { from: BOOK_W, frames: 2, pxPerFrame: 8 * FRAME_MS });
    d.phase("hold");
    d.frames(31);
    d.phase("release");
    d.up();
    d.phase("settle");
    d.settle();
  },

  /**
   * 5b — the same gesture, released while still moving slowly.
   *
   * Below the commit threshold and below the flick threshold, so it springs back. Here for
   * the reference population as much as for itself: a spring-back is the other way a fold
   * legitimately ends, and the null it emits at the end of its tween is what a *correct*
   * disappearance looks like. Whatever that measures is the floor the deletions have to be
   * separated from.
   */
  "spring-back"(d) {
    d.phase("press");
    d.press(BOOK_W, SIZE.h);
    d.phase("drag");
    const { x } = dragLeft(d, { from: BOOK_W, frames: 12, pxPerFrame: 16 });
    d.phase("nearly-stopped");
    const crawl = dragLeft(d, { from: x, frames: 12, pxPerFrame: 0.8 });
    d.phase("release");
    crawl.release();
    d.phase("settle");
    d.settle();
  },

  /**
   * 6 — the other corner, grabbed mid-flight.
   *
   * A turn is running and the reader reaches for the left-hand corner instead. Two sheets
   * are involved, so nothing carries over — but the sheet in flight still has to go
   * somewhere, and "nowhere, this frame" is the one answer that cannot be right.
   */
  "opposite-corner"(d) {
    d.phase("turn");
    d.frame(() => d.fold.go(1));
    // Thirteen frames into a 640ms tween puts the sheet at p ≈ 0.62 — as near the audit's
    // 0.601 as a 16ms grid reaches, which is the point of stating the p it was grabbed at
    // rather than the frame count.
    d.frames(13);
    d.phase("grab-other");
    d.press(0, SIZE.h);
    d.phase("drag");
    const across = dragLeft(d, { from: 0, frames: 20, pxPerFrame: -12 });
    d.phase("release");
    across.release();
    d.phase("settle");
    d.settle();
  },

  /**
   * 7 — a trackpad swipe that overruns.
   *
   * Sixteen events at 40px against a 600px span, so the accumulator passes 1.0 and keeps
   * going: the reader has swiped harder than one page's worth, which is what a trackpad
   * flick usually is. The fold is clamped at p = 1 for the rest of the gesture, and then
   * the settle has to decide what to do with a turn that has already arrived.
   */
  "wheel-overrun"(d) {
    d.phase("swipe");
    d.frames(16, () => d.fold.wheel(40, 0, 600));
    d.phase("settle");
    d.settle();
  },

  /**
   * 7b — the same swipe, stopped short.
   *
   * Half a page's worth, then the fingers lift. It is here for the reference population as
   * much as for the handoff: while a swipe drives the fold the corner's height is `arcY`
   * called directly, so these are the frames that establish what agreement with the arc
   * looks like when a path actually agrees with it.
   */
  "wheel-short"(d) {
    d.phase("swipe");
    d.frames(8, () => d.fold.wheel(40, 0, 600));
    d.phase("settle");
    d.settle();
  },

  /**
   * 8 — the same sheet, turned two ways.
   *
   * A button press against a drag whose finger traces the arc the geometry module defines.
   * Both end up as a settle tween covering the same range; if the corner's height is a
   * function of progress, the two must draw the same curve.
   */
  "button-vs-drag"(d) {
    d.phase("button");
    d.frame(() => d.fold.go(1, SIZE.h));
    d.settle();
  },

  "drag-along-arc"(d) {
    d.phase("press");
    d.press(BOOK_W, SIZE.h);
    d.phase("drag");
    // The finger follows `arcY`, which is what the corner is supposed to do — so the
    // engine's job at the release is to carry on drawing the arc it was handed.
    const traced = dragLeft(d, {
      from: BOOK_W,
      frames: 8,
      pxPerFrame: 24,
      y: (x) => d.arcY((BOOK_W - x) / SWEEP, SIZE.h),
    });
    d.phase("release");
    traced.release();
    d.phase("settle");
    d.settle();
  },

  /**
   * 9 — the cursor slides down the outer edge, from one corner's catchment to the other's.
   *
   * Not on the audit's list. `hover` carries the peel's progress across a corner change so
   * the lift hands over instead of restarting from flat, which is right — but it carries it
   * onto a new `cornerY`, and the corner's height is `arcY(p, cornerY)`. Halfway down the
   * edge the pivot flips from the top corner to the bottom one and the same progress is
   * suddenly measured from the other end of the page.
   */
  /**
   * The cursor arrives at a corner and then leaves it, which is the peel's whole life.
   *
   * The second reference population: a peel that drops all the way down and *then* reports
   * no fold is the correct way for a lifted corner to go away, and the null it ends on is
   * one that costs the reader nothing.
   */
  "peel-away"(d) {
    d.phase("arrive");
    d.hover(BOOK_W - 20, SIZE.h - 20);
    d.frames(14, () => d.fold.hover({ x: BOOK_W - 20, y: SIZE.h - 20 }, BOOK_W));
    d.phase("leave");
    d.hover(BOOK_W - 400, SIZE.h / 2);
    d.frames(24, () => d.fold.hover({ x: BOOK_W - 400, y: SIZE.h / 2 }, BOOK_W));
  },

  "edge-slide"(d) {
    d.phase("hover-top");
    for (let y = 40; y < 440; y += 40) d.hover(BOOK_W, y);
    d.frames(10, () => d.fold.hover({ x: BOOK_W, y: 430 }, BOOK_W));
    d.phase("cross-midpoint");
    d.hover(BOOK_W, 460);
    d.phase("hover-bottom");
    d.frames(10, () => d.fold.hover({ x: BOOK_W, y: 460 }, BOOK_W));
  },
};

/* — running ————————————————————————————————————————— */

function run(fold_, name) {
  const d = driver(fold_);
  try {
    SCENARIOS[name](d);
  } finally {
    d.restore();
  }

  const parts = segments(d.grid);
  const empty = () => ({ px: 0, p: 0, n: 0, lift: 0, wanted: 0, peak: { lift: 0, p: 0 } });
  const result = {
    name,
    commits: d.commits.length,
    /** Interior Δv, split by author: only the machine's is evidence about a noise floor. */
    machine: [],
    finger: [],
    boundary: [],
    release: [],
    jumps: vanishings(d.emissions, d.cornerX),
    stall: { ms: 0, at: null },
    dwell: { ms: 0, at: null },
    arc: { engine: empty(), hand: empty() },
  };

  for (const segment of parts) {
    const { steps, deltas } = kinematics(segment);
    for (const delta of deltas) {
      if (!delta.interior) (delta.release ? result.release : result.boundary).push(delta);
      else if (delta.at.author === "hand") result.finger.push(delta);
      else result.machine.push(delta);
    }
    for (const gate of ["stall", "dwell"]) {
      const found = longestStill(steps, gate === "stall" ? "stalled" : "dwelt");
      if (found.ms > result[gate].ms) result[gate] = found;
    }
    for (const [author, bucket] of Object.entries(arcError(segment, d.arcY))) {
      const into = result.arc[author];
      into.n += bucket.n;
      if (bucket.px > into.px) {
        into.px = bucket.px;
        into.p = bucket.p;
        into.lift = bucket.lift;
        into.wanted = bucket.wanted;
      }
      if (bucket.peak.lift > into.peak.lift) into.peak = bucket.peak;
    }
  }

  const pick = (list, key) =>
    list.reduce((best, item) => (item[key] > (best?.[key] ?? -1) ? item : best), null);
  result.worstMachine = pick(result.machine, "dv");
  result.worstBoundary = pick(result.boundary, "dv");
  result.worstRelease = pick(result.release, "dv");
  result.worstJump = pick(result.jumps, "px");
  return result;
}

/**
 * Scenarios in which no pointer is ever down.
 *
 * Their `hand`-authored frames are the wheel's, not a finger's, so their corner height was
 * synthesised from progress and the arc invariant applies to them as much as to a tween's.
 * Everywhere else a `hand` frame is a finger and `arcY` has no claim on it.
 */
const POINTER_FREE = new Set(["wheel-overrun", "wheel-short", "button-vs-drag"]);

const NAMES = Object.keys(SCENARIOS);

async function measure(ref) {
  const fold_ = await load(ref);
  const only = arg("--scenario", null);
  const names = only ? NAMES.filter((n) => n === only) : NAMES;
  if (!names.length) {
    console.error(`\n  No scenario named "${only}". Known: ${NAMES.join(", ")}\n`);
    process.exit(1);
  }
  return { label: fold_.label, arcY: fold_.arcY, results: names.map((name) => run(fold_, name)) };
}

/**
 * Every frame of one scenario, which is what you want the moment one fails.
 *
 * A number in a table says a handoff is wrong; the grid says which frame, what the corner
 * did on it and who was driving. `Δv` here is against the previous frame regardless of
 * authorship, so the column is readable straight down rather than split into two
 * populations — the classification is the assertion's job, not the trace's.
 */
function trace(fold_, name) {
  const d = driver(fold_);
  try {
    SCENARIOS[name](d);
  } finally {
    d.restore();
  }
  console.log(`\n  ${name}\n`);
  console.log(
    `  ${"f".padStart(4)}${"t".padStart(7)}  ${"phase".padEnd(16)}${"author".padEnd(8)}` +
      `${"p".padStart(8)}${"px".padStart(10)}${"py".padStart(9)}${"step".padStart(9)}${"v".padStart(8)}${"Δv".padStart(8)}`,
  );
  let previous = null;
  let lastV = null;
  for (const [index, row] of d.grid.entries()) {
    const step = previous ? Math.hypot(row.x - previous.x, row.y - previous.y) : null;
    const v = step === null ? null : step / FRAME_MS;
    const dv = v === null || lastV === null ? null : Math.abs(v - lastV);
    console.log(
      `  ${String(index + 1).padStart(4)}${String(row.t).padStart(7)}  ${row.label.padEnd(16)}` +
        `${row.author.padEnd(8)}${fixed(row.p, 3).padStart(8)}${fixed(row.x, 1).padStart(10)}` +
        `${fixed(row.y, 1).padStart(9)}${fixed(step, 1).padStart(9)}${fixed(v, 2).padStart(8)}` +
        `${fixed(dv, 2).padStart(8)}${row.committed ? "  ← commit" : ""}`,
    );
    previous = row;
    lastV = v;
  }
  console.log("");
}

const fixed = (n, places = 3) => (n === null || n === undefined ? "—" : n.toFixed(places));

/** The arc error this scenario is answerable for: a tween's always, a wheel's too. */
const arcOf = (r) =>
  POINTER_FREE.has(r.name) && r.arc.hand.px > r.arc.engine.px ? r.arc.hand : r.arc.engine;

/**
 * What each scenario has to be true *about the page*, beyond being continuous.
 *
 * Two of the defects on the audit's list are decisions rather than motions, and a
 * continuity metric cannot see a decision. A drag released short of the commit threshold
 * with the finger stationary either turns the page or it does not, and both answers are
 * perfectly smooth.
 */
const EXPECT = {
  "hold-then-release": (r) =>
    r.commits > 0
      ? "released at p = 0.20, below COMMIT_AT, after 500ms stationary — and it committed"
      : null,
  "spring-back": (r) =>
    r.commits > 0 ? "released below both thresholds while still moving — and it committed" : null,
};

/** Every way this scenario fails, in the order a reader would notice them. */
function faults(r) {
  const out = [];
  const boundary = r.worstBoundary;
  if ((boundary?.dv ?? 0) > VELOCITY_STEP) {
    out.push(
      `velocity steps ${fixed(boundary.from.v, 2)} → ${fixed(boundary.to.v, 2)} px/ms ` +
        `across ${boundary.handoff} (Δv ${fixed(boundary.dv, 2)}, limit ${VELOCITY_STEP})`,
    );
  }
  const jump = r.worstJump;
  if ((jump?.px ?? 0) > JUMP_PX) {
    out.push(
      `the fold is deleted at p = ${fixed(jump.p, 3)}${jump.peel ? " (a lifted corner)" : ""}, ` +
        `dropping the corner ${fixed(jump.px, 1)}px (limit ${JUMP_PX})`,
    );
  }
  if (r.stall.ms > STALL_MS) {
    out.push(
      `a settle tween holds the corner still for ${r.stall.ms}ms (limit ${STALL_MS}); ` +
        `${r.dwell.ms}ms of the fold is motionless in total`,
    );
  }
  if (POINTER_FREE.has(r.name) && r.arc.engine.px > ARC_PX) {
    const arc = r.arc.engine;
    out.push(
      `the corner leaves the arc by ${fixed(arc.px, 1)}px (limit ${ARC_PX}) — at p = ` +
        `${fixed(arc.p, 2)} it is ${fixed(arc.lift, 1)}px up where arcY says ` +
        `${fixed(arc.wanted, 1)}px; its lift peaks at ${fixed(arc.peak.lift, 1)}px at p = ` +
        `${fixed(arc.peak.p, 2)} against arcY's 64.0px at p = 0.50`,
    );
  }
  const expected = EXPECT[r.name]?.(r);
  if (expected) out.push(expected);
  return out;
}

function report(run_) {
  console.log(`\n  ${run_.label}\n`);
  console.log(
    `    ${"scenario".padEnd(19)}${"Δv bound".padStart(10)}${"Δv rel".padStart(8)}${"Δv inner".padStart(10)}` +
      `${"jump px".padStart(10)}${"stall".padStart(8)}${"dwell".padStart(8)}${"arc px".padStart(9)}` +
      `  worst handoff`,
  );
  let failed = 0;
  const detail = [];
  for (const r of run_.results) {
    const bad = faults(r);
    if (bad.length) failed += 1;
    console.log(
      `  ${bad.length ? "✗" : "✓"} ${r.name.padEnd(19)}${fixed(r.worstBoundary?.dv, 2).padStart(10)}` +
        `${fixed(r.worstRelease?.dv, 2).padStart(8)}` +
        `${fixed(r.worstMachine?.dv, 2).padStart(10)}` +
        `${fixed(r.worstJump?.px, 1).padStart(10)}` +
        `${String(r.stall.ms).padStart(8)}` +
        `${String(r.dwell.ms).padStart(8)}` +
        `${`${fixed(arcOf(r).px, 1)}${POINTER_FREE.has(r.name) ? "" : "*"}`.padStart(9)}` +
        `  ${r.worstBoundary?.handoff ?? "—"}`,
    );
    for (const line of bad) detail.push(`  ${r.name}: ${line}`);
  }
  if (detail.length) {
    console.log("");
    for (const line of detail) console.log(line);
  }
  console.log(
    `\n  ${run_.results.length - failed}/${run_.results.length} continuous. ` +
      `Limits: Δv ${VELOCITY_STEP} px/ms, jump ${JUMP_PX}px, stall ${STALL_MS}ms, arc ${ARC_PX}px.` +
      `\n  Δv rel is the launch at a release — reported, not asserted; see "The release".`,
  );
  console.log(
    `  * arc error reported, not asserted: a fold under a finger is at the finger, and\n` +
      `    a drag along the bottom edge is meant to have no lift at all. See ARC_PX.`,
  );
  return failed;
}

const quantile = (list, q) =>
  list.length ? list[Math.min(list.length - 1, Math.floor(q * list.length))] : 0;

function calibrate(run_) {
  const gather = (key) => run_.results.flatMap((r) => r[key].map((x) => x.dv)).sort((a, b) => a - b);
  const machine = gather("machine");
  const finger = gather("finger");
  const boundary = gather("boundary");
  console.log(`\n  Δv populations, px/ms — ${run_.label}\n`);
  const line = (name, list) =>
    console.log(
      `  ${name.padEnd(34)} n=${String(list.length).padStart(4)}  ` +
        `median ${fixed(quantile(list, 0.5))}  p95 ${fixed(quantile(list, 0.95))}  max ${fixed(list.at(-1) ?? 0)}`,
    );
  line("interior, machine (engine or peel)", machine);
  line("interior, finger (the harness's own)", finger);
  line("boundary (a handoff)", boundary);

  console.log(`\n  worst machine-interior Δv per scenario — the noise floor's sources:\n`);
  for (const r of [...run_.results].sort((a, b) => (b.worstMachine?.dv ?? 0) - (a.worstMachine?.dv ?? 0))) {
    console.log(`  ${r.name.padEnd(19)} ${fixed(r.worstMachine?.dv, 3).padStart(8)}  n=${r.machine.length}`);
  }

  console.log(`\n  worst boundary Δv per scenario, sorted:\n`);
  for (const r of [...run_.results].sort((a, b) => (b.worstBoundary?.dv ?? 0) - (a.worstBoundary?.dv ?? 0))) {
    const w = r.worstBoundary;
    console.log(
      `  ${r.name.padEnd(19)} ${fixed(w?.dv, 2).padStart(8)}  ` +
        `${w ? `${fixed(w.from.v, 2)} → ${fixed(w.to.v, 2)} px/ms` : "—"}  ${w?.handoff ?? ""}`,
    );
  }

  console.log(`\n  arc error against arcY, px — engine frames vs directly-positioned frames:\n`);
  for (const r of run_.results) {
    const hand = POINTER_FREE.has(r.name) ? `${fixed(r.arc.hand.px, 2)} (n=${r.arc.hand.n})` : "finger — n/a";
    console.log(
      `  ${r.name.padEnd(19)} engine ${`${fixed(r.arc.engine.px, 2)} (n=${r.arc.engine.n})`.padEnd(14)}` +
        ` direct ${hand.padEnd(16)} peak lift ${fixed(arcOf(r).peak.lift, 1)} at p=${fixed(arcOf(r).peak.p, 2)}`,
    );
  }

  console.log(`\n  vanishings (px lost when a fold was deleted), stall, dwell, commits:\n`);
  for (const r of run_.results) {
    console.log(
      `  ${r.name.padEnd(19)} jump ${fixed(r.worstJump?.px, 2).padStart(8)}` +
        ` at p=${fixed(r.worstJump?.p, 3).padStart(6)}${r.worstJump?.peel ? " (peel)" : "       "}` +
        `  stall ${String(r.stall.ms).padStart(4)}  dwell ${String(r.dwell.ms).padStart(4)}` +
        `  commits ${r.commits}  n=${r.jumps.length}`,
    );
  }
  console.log("");
}

const REF = arg("--ref", null);

if (has("--trace")) {
  const only = arg("--scenario", null);
  if (!only || !SCENARIOS[only]) {
    console.error(`\n  --trace needs --scenario <name>. Known: ${NAMES.join(", ")}\n`);
    process.exit(1);
  }
  trace(await load(REF), only);
} else if (has("--calibrate")) {
  calibrate(await measure(REF));
} else if (has("--both")) {
  /*
   * The baseline first, and its failures are not this command's verdict.
   *
   * `--both` exists to show a change's effect, so the exit code follows the working tree
   * alone — the revision is there to be failed. A continuity harness that passes on
   * unmodified HEAD would be worthless, and `--ref HEAD` on its own is how that is checked.
   */
  report(await measure(arg("--against", "HEAD")));
  process.exit(report(await measure(null)) ? 1 : 0);
} else {
  process.exit(report(await measure(REF)) ? 1 : 0);
}
