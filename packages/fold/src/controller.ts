import {
  arcY,
  bind,
  clamp,
  cornerX,
  progressFrom,
  type Direction,
  type PageSize,
  type Point,
} from "./geometry.js";

/** The live fold, or null when the book is at rest. */
export interface TurnState {
  dir: Direction;
  cornerY: number;
  px: number;
  py: number;
  /** Normalised turn progress, 0 → 1. */
  p: number;
  dragging: boolean;
  /**
   * True when this is only a corner lifted under the cursor, not a turn.
   *
   * A peel is emitted as a turn at about 4% progress, which is what makes the
   * geometry and the painting shared — but a renderer that treats it as a turn
   * gets things wrong that depend on the page actually leaving: the paper behind
   * it, the backings, anything that says "this half is being vacated". Two bugs
   * in this file's history came from inferring "is this a turn?" from `p`.
   */
  peel: boolean;
}

/** Which corner is peeling under the cursor. */
export type PeelCorner = "rt" | "rb" | "lt" | "lb" | null;

export interface FoldControllerOptions {
  size: PageSize;
  /** Total turnable sheets. */
  leafCount: () => number;
  /** Sheets already turned. */
  currentLeaf: () => number;
  /** Full-turn duration in ms. */
  flipMs?: () => number;
  onTurn: (turn: TurnState | null) => void;
  /** Advance the committed page by `dir`. */
  onCommit: (dir: Direction) => void;
  onPeel?: (corner: PeelCorner) => void;
  /**
   * Has the reader asked their system for less motion?
   *
   * Passed in rather than read here, because the controller takes numbers and knows nothing
   * about the environment — the owner already decides `flipMs`, and this is the same kind of
   * decision. Consulted per turn, not once at construction, so changing the system setting
   * takes effect without reloading the book.
   */
  reduceMotion?: () => boolean;
}

/** A drag shorter than this is a tap, not a turn. */
/**
 * The shape of every turn: `1 − (1 − t)^EASE_OUT_POWER`.
 *
 * Fitted to the reference product rather than chosen, because the brief is to match it. Their turn
 * was captured on the same document through `curl-motion.mjs --series`, four runs, and the exponent
 * and a free start-offset were grid-searched against the frame-by-frame trajectory:
 *
 *   1 − (1 − t)^2.45     RMS 0.029, offset 0ms      ← what they do
 *   cubic out   ^3       RMS 0.057
 *   quad out    ^2       RMS 0.059
 *   cruise (was ours)    RMS 0.210
 *   in-out      (was ours, bursts)  RMS 0.267
 *
 * A zero best-offset matters: it says the capture caught the turn's own first frame, so the fast
 * start below is theirs and not an artefact of frames the screencast missed.
 *
 * So the sheet leaves at 2.45x its average speed, covers 42% of the page in the first fifth of the
 * turn and 82% by halfway, and arrives with zero velocity. That is a *fast* start, and it is the
 * opposite of what this file previously concluded — `cruise` was built to soften a standing start
 * on the reasoning that a cubic ease-out "flips very fast", and it was fitted to nothing. Measured,
 * the product being matched flips very fast on purpose and slows to nothing at the end; the
 * deceleration is what reads as weight, not a gentle departure.
 *
 * One shape for every path, which is the other half of the match. A released drag, a flick, a wheel
 * settle and an untouched turn all ran ease-out already; the unprompted turn was the exception, and
 * being the exception is what made it feel like a different mechanism.
 *
 * **What this number is not.** 2.45 is fitted to their *on-screen* displacement — where the fold has
 * got to, frame by frame — and it is set here on the *tween*, which are not the same curve. Progress
 * reaches the screen through this file's fold geometry, and re-measuring ours after the change reads
 * the on-screen exponent back as 1.8, not 2.45. So the two products' traces are much closer than
 * they were (RMS against their curve went 0.369 to 0.149) and still not equal.
 *
 * Do not close that gap by winding this number up until the trace matches. The residual is mostly
 * not timing: their fold is a flat warp and ours is a cylinder, so the centroid of what changed
 * moves differently for identical corner motion, and our own trace is fitted poorly by *any* power
 * curve (RMS 0.124, against 0.029 for theirs) — a shape difference, not an exponent difference.
 * Distorting the tween to compensate would fit the instrument and mis-move the corner. What is left
 * is a fold-geometry question, and the fold is the part of this product that is ahead.
 */
const EASE_OUT_POWER = 2.45;

const TAP_SLOP = 5;
/** Every animation collapses to this when the reader has asked for less motion. */
const REDUCED_MS = 1;
/**
 * Radial distance from a corner within which the page can be taken hold of.
 *
 * This is the whole gesture model: a page turns because you grabbed a *corner*,
 * the way it does on paper. Pressing the middle of a page does nothing — it
 * leaves the press for text selection and for links, which is what the middle of
 * a page is for.
 *
 * The same radius arms the hover peel, deliberately: what lifts under the cursor
 * is exactly what can be pulled, so the affordance and the hit target cannot
 * drift apart.
 */
const GRAB_RADIUS = 110;
/**
 * How far in from the outer edge a press still starts a turn, at any height.
 *
 * Corners alone were not enough. Heyzine turns from its bottom corner *and* from the
 * middle of the outer edge — checked against it directly — and only refuses the middle
 * of the page, which is the part that has to stay free for selecting text and pressing
 * links. Ours refused everything but the corners, so reading a long document meant
 * hitting a 110px target on every page instead of grabbing the side of the book, and a
 * grab that misses reads as the drag not working at all.
 *
 * The band is deliberately narrower than the corner radius: near a corner the fold has
 * an obvious pivot, while an edge grab has to choose one, so it should take a more
 * deliberate press.
 */
const EDGE_GRAB = 44;
/**
 * Leaving takes a wider radius than arriving.
 *
 * With one threshold, a pointer sitting near the boundary crosses it on the
 * jitter of a hand and the corner flutters up and down. That reads as the whole
 * book glitching even though every frame is drawn on time — which is why it
 * survived several rounds of frame-time profiling untouched.
 */
const PEEL_RELEASE_RADIUS = 148;
const PEEL_PROGRESS = 0.045;
/** The peel is a gesture, not a state change, so it is animated both ways. */
const PEEL_IN_MS = 160;
const PEEL_OUT_MS = 220;
/** Commit rather than spring back past this much travel. */
const COMMIT_AT = 0.3;
/** …or below it, if the release was a flick this fast (client px/ms). */
const FLICK_AT = 0.5;
const WHEEL_COMMIT_AT = 0.22;
const WHEEL_IDLE_MS = 110;
const QUEUE_CAP = 4;

interface DragSession {
  dir: Direction;
  cornerY: number;
  px: number;
  py: number;
  p: number;
  /**
   * Pointer-to-fold offset, in the same units as `px`/`py`.
   *
   * Zero for a press on a page at rest, which is every drag that did not interrupt
   * something. Non-zero only when the press caught a sheet in flight — see
   * `pointerDown`, which explains why the fold follows the finger's movement rather
   * than its position in that one case.
   */
  offsetX: number;
  offsetY: number;
  /** True when this drag took a turn that was already running away from its tween. */
  resumed: boolean;
  moved: boolean;
  lastClientX: number;
  lastTime: number;
  velocity: number;
}

/**
 * Drives the fold: drag, flick, keyboard, buttons and two-finger swipe.
 *
 * Every input feeds one requestAnimationFrame tween, so handing off between
 * them can never jump — a drag released mid-turn continues from exactly where
 * the finger left it. There are deliberately no CSS transitions on the fold.
 *
 * Framework-agnostic by design: it consumes coordinates already converted to
 * unscaled design units and emits state through callbacks, so the PDF viewer
 * and the catalogue builder share one implementation.
 */
export class FoldController {
  #options: FoldControllerOptions;
  #drag: DragSession | null = null;
  #turn: TurnState | null = null;
  #raf = 0;
  /**
   * A settle tween is scheduled or running.
   *
   * Not the same question as `#turn !== null`, and the difference is a whole frame
   * wide. `#settle` only asks for an animation frame; `#turn` is not assigned until
   * that callback runs, so for the rest of the current task the controller looked
   * idle to anything that asked. Two `go()` calls in one task therefore both saw a
   * null `#turn` and the second replaced the first — two presses, one page. This is
   * set synchronously, so a turn counts as under way from the moment it is decided.
   */
  #settling = false;
  #queue = 0;
  #wheel = 0;
  #wheelTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Magnitude of the last horizontal wheel delta seen.
   *
   * Only to tell a decaying tail from a hand putting energy back in — see `wheel`.
   */
  #wheelLast = 0;
  /** This swipe has already caused a turn and may not cause another. */
  #wheelSpent = false;
  #wheelEndTimer: ReturnType<typeof setTimeout> | null = null;
  #suppressClick = false;
  /**
   * The lifted corner, while it is lifting, resting or dropping.
   *
   * Tracked explicitly rather than inferred from the emitted progress: mid-tween
   * the fold is at some value between 0 and PEEL_PROGRESS, and a test for "is
   * this a peel?" based on that value answers no, which strands the corner.
   */
  #peel: {
    corner: PeelCorner;
    dir: Direction;
    cornerY: number;
    p: number;
    target: number;
  } | null = null;
  #peelRaf = 0;
  /**
   * The corner last announced through `onPeel`.
   *
   * Kept separately from `#peel`, because the two go out of step on purpose: a
   * retract announces null straight away and then keeps `#peel` alive for the length
   * of the drop tween, so `#peel` cannot answer "what has the cursor been told?".
   */
  #peelShown: PeelCorner = null;

  constructor(options: FoldControllerOptions) {
    this.#options = options;
  }

  get turn(): TurnState | null {
    return this.#turn;
  }

  /** True when the last pointer sequence was a drag, so its click is bogus. */
  get shouldSuppressClick(): boolean {
    return this.#suppressClick;
  }

  consumeClickSuppression(): boolean {
    const suppress = this.#suppressClick;
    this.#suppressClick = false;
    return suppress;
  }

  // — programmatic turns ————————————————————————————————

  /**
   * Turn one sheet.
   *
   * A press during an existing turn is queued rather than dropped, so hammering
   * the arrow key riffles through pages instead of ignoring all but the first.
   */
  go(dir: Direction, cornerY?: number): void {
    if (this.#drag) return;

    /*
     * What counts as "a turn is already running" was wrong here in both directions at
     * once, and both are recorded because the naive test — `if (this.#turn)` — reads as
     * obviously right.
     *
     * It said *yes* to a resting hover peel. A peel is emitted as a turn and holds
     * `#turn` non-null for as long as the cursor stays near the corner, which is
     * indefinitely, so with the pointer parked where a reader reaches to turn a page
     * every key press and every button click queued instead of turning. Reproduced:
     * cursor near a corner, three arrow presses, zero turns — and then a single later
     * Next click turned three pages as the queue drained. `wheel` and `hover` already
     * carried the peel exclusion; this call site had been missed.
     *
     * It said *no* for the first frame of a real turn. `#settle` schedules a rAF and
     * nothing else, so between `go` returning and that callback running `#turn` is still
     * null. Two `go()` calls in one task — a key repeat delivered as a pair, a click
     * handler that also dispatches a synthetic key — both got past this guard, and the
     * second call's `#settle` cancelled the first's frame and took its place. Two
     * presses, one page. `#settling` is set synchronously by `#settle`, which closes it.
     */
    if (this.#settling || (this.#turn !== null && !this.#turn.peel)) {
      this.#queue = clamp(this.#queue + dir, -QUEUE_CAP, QUEUE_CAP);
      return;
    }

    if (!this.#canTurn(dir)) {
      this.#queue = 0;
      return;
    }

    /*
     * One duration for every turn, and it is `flipMs` exactly.
     *
     * Two multipliers used to live here — `* 2.4` for a lone press, `* 0.64` floored at 340ms for a
     * queued one — which at the default `flipMs` put a lone turn at 1680ms and every turn behind it
     * at 448ms. That is a 3.75x step in speed between the first page you turn and the second, and
     * reading puts you across it constantly: any press landing while a turn is still running is
     * queued, so the fast path is the normal one and the slow path is what you get once.
     *
     * The reference product has a single speed. Measured on the same document, four runs, through
     * `curl-motion.mjs`: a 623ms turn sweeping 96% of the book's width per second, with no second
     * mode to switch into. Ours measured 1630ms at 32%/s — three times slower, before any question
     * of shape.
     *
     * So both multipliers are gone rather than retuned. A riffle is now five 640ms turns instead of
     * one 1680 and four 448s, which is both shorter overall and free of the step. If a riffle should
     * feel different from a single turn, the way to get there is overlapping sheets — starting the
     * next turn before the last one lands, as paper does — not a second duration. That is unbuilt
     * and unmeasured against them; it is not smuggled in here.
     *
     * `#queue` still orders a burst; it no longer changes how any turn in one moves.
     */
    const duration = this.#ms(this.#flipMs());

    this.#settle({
      from: 0,
      to: 1,
      duration,
      dir,
      cornerY: cornerY ?? this.#options.size.h,
      /*
       * The same ease-out as every gesture path — see `EASE_OUT_POWER`, which is fitted to the
       * product this is matching.
       *
       * What was here before was an argument for giving an unprompted turn a *different* shape,
       * on the grounds that a key press "continues nothing" and so should not leave at speed. It
       * reads well and it was never checked against the thing it cited. Fitted, their turn leaves
       * at 2.45x its average speed from a standing start — the fast departure is the reference
       * behaviour, and the two curves invented to avoid it (`cruise`, `inout`) are the two worst
       * fits to it of any candidate tried.
       */
      easing: "out",
    });
  }

  /**
   * Abandon a turn that is under way, without committing it.
   *
   * For an owner that is about to change the page by some other route — a thumbnail, a
   * deep link, a search result. `book.ts#goTo` reassigned its leaf and repainted while a
   * tween was still running; the tween then finished against the *new* spread and fired
   * `onCommit`, which advanced the leaf a second time, and the reader landed one page
   * past the one they had asked for. There was no way to say "that turn is off" from
   * outside, so this is it.
   *
   * The turn did not happen, so `onCommit` is not called and anything queued behind it is
   * dropped: those presses were aimed at the page the reader has just navigated away from.
   *
   * A live drag is left completely alone. A hand on the page outranks a programmatic jump,
   * and `pointerUp` still has to decide what that gesture meant — cancelling underneath it
   * would leave a drag session driving a fold nobody is showing. A resting hover peel is
   * left alone too: it is emitted as a turn but it is not one, and clearing it would drop
   * the corner out from under a cursor that has not moved, with no event to lift it again.
   *
   * A swipe-driven fold *is* cleared even though no tween is running yet. It is the same
   * bug in different clothes — the swipe's settle timer would otherwise fire after the
   * jump and commit onto the new leaf, which is exactly the off-by-one page being fixed.
   */
  cancelTurn(): void {
    if (this.#drag) return;

    this.#queue = 0;
    if (this.#wheelTimer) clearTimeout(this.#wheelTimer);
    this.#wheelTimer = null;
    this.#wheel = 0;

    // Captured before the tween is stopped, because `#settling` is half the answer: the
    // other half is a swipe still driving the fold, which has a `#turn` but no tween.
    const running = this.#settling || (this.#turn !== null && !this.#turn.peel);
    this.#stopTween();
    if (running) this.#emit(null);
  }

  /**
   * The nearest turnable corner to a point, or null.
   *
   * Shared by `hover` and `pointerDown` so the corner that lifts is the corner
   * that can be grabbed. Nearest rather than first, or the top corner would win
   * a press that is plainly closer to the bottom one.
   */
  #cornerAt(
    local: Point,
    bookW: number,
    radius: number,
  ): { corner: PeelCorner; dir: Direction; cornerY: number } | null {
    const { w, h } = this.#options.size;
    const corners: [PeelCorner, Point, Direction][] = [
      ["rt", { x: bookW, y: 0 }, 1],
      ["rb", { x: bookW, y: h }, 1],
      ["lt", { x: 0, y: 0 }, -1],
      ["lb", { x: 0, y: h }, -1],
    ];

    let best: { corner: PeelCorner; dir: Direction; cornerY: number } | null = null;
    let nearest = Infinity;
    for (const [corner, point, dir] of corners) {
      if (!this.#canTurn(dir)) continue;
      const distance = Math.hypot(local.x - point.x, local.y - point.y);
      // A corner already lifted keeps a wider catchment, so drifting around near
      // it cannot chatter the fold on and off.
      const limit = this.#peel?.corner === corner ? PEEL_RELEASE_RADIUS : radius;
      if (distance > limit || distance >= nearest) continue;
      nearest = distance;
      best = { corner, dir, cornerY: point.y };
    }
    if (best) return best;

    /*
     * The outer edge, between the corners.
     *
     * Only reached when no corner claimed the press, so a corner still wins its own
     * catchment and the pivot it implies. Here the pivot has to be chosen: the nearer
     * corner, which is the one the page would bend around if it were paper.
     */
    if (local.y < 0 || local.y > h) return null;
    const cornerY = local.y < h / 2 ? 0 : h;
    if (Math.abs(local.x - bookW) <= EDGE_GRAB && this.#canTurn(1)) {
      return { corner: cornerY === 0 ? "rt" : "rb", dir: 1, cornerY };
    }
    if (Math.abs(local.x) <= EDGE_GRAB && this.#canTurn(-1)) {
      return { corner: cornerY === 0 ? "lt" : "lb", dir: -1, cornerY };
    }
    return null;
  }

  /**
   * Is this point inside a corner's grab zone?
   *
   * Public so the viewer can keep the corners reserved for turning. A tap on one
   * turns the page, so anything else bound to a click — magnifying, say — has to
   * know where the fold's territory ends, and there should only be one answer to
   * that question. Named for what it asks rather than for corners: since the outer
   * edge grabs too, `isCorner` had stopped describing it.
   */
  grabs(local: Point, bookW: number): boolean {
    return this.#cornerAt(local, bookW, GRAB_RADIUS) !== null;
  }

  // — dragging ————————————————————————————————————————

  /**
   * @param local  Pointer in unscaled design units, origin at the book's top-left.
   * @param bookW  Book width in design units (two pages wide in spread mode).
   * @returns false when the press was not on a corner, which leaves the event
   *          alone — the middle of a page belongs to text selection and links.
   */
  pointerDown(local: Point, bookW: number, clientX: number): boolean {
    const hit = this.#cornerAt(local, bookW, GRAB_RADIUS);
    if (!hit) return false;

    const { w } = this.#options.size;
    // In spread mode the right-hand sheet starts one page across.
    const pageX = hit.dir > 0 && bookW > w ? w : 0;
    const rawX = clamp(local.x - pageX, -w, 2 * w);

    /*
     * A press that lands on a sheet already in flight takes that sheet over instead of
     * dropping it.
     *
     * This used to be `cancelAnimationFrame` followed by `#emit(null)`, and the three
     * things that costs are all visible at once: the fold vanished in a single frame, so
     * the spread the reader had just watched leave came straight back; `onCommit` never
     * ran, so the page they were half way through turning was un-turned; and the queue
     * went with it. Grabbing a page mid-turn is the one moment a reader is most likely to
     * reach for it, and it read as the book losing the page.
     *
     * Only a turn going the same way is taken over. A peel is not a turn — the corner is
     * at 4.5% and `#settle` drops it anyway — and a turn going the *other* way belongs to
     * a different sheet: the reader has grabbed the left corner while a right-hand page is
     * flying, and carrying that page's progress over to a left-hand pivot would be a
     * larger discontinuity than clearing it. That case still clears, and it is the one gap
     * knowingly left here.
     */
    const resumed =
      this.#turn !== null && !this.#turn.peel && this.#turn.dir === hit.dir ? this.#turn : null;

    this.#stopTween();
    /*
     * The queue goes too, and that is deliberate rather than the leftover it looks like.
     * A hand on the page ends a riffle: replaying presses that were still outstanding once
     * the reader has taken hold would turn pages nobody is asking for any more.
     */
    this.#queue = 0;
    /*
     * The wheel's settle timer, not only the frame loop.
     *
     * `pointerDown` cancelled `#raf` and cleared `#queue` but left `#wheelTimer` armed, so
     * WHEEL_IDLE_MS after the last swipe event `#settleWheel` woke up, read `this.#turn` —
     * by then the drag's own state — and started a settle tween underneath a live drag.
     * The two wrote alternate frames, which is a fold that visibly shakes rather than one
     * that moves, and the tween could reach the end and fire `onCommit` with the pointer
     * still down.
     *
     * `#wheelEndTimer`, `#wheelSpent` and `#wheelLast` are left alone on purpose: they are
     * the tail-versus-flick bookkeeping, they touch nothing but themselves, and clearing
     * the timer without the flag would leave a spent gesture spent for good.
     */
    if (this.#wheelTimer) clearTimeout(this.#wheelTimer);
    this.#wheelTimer = null;
    this.#wheel = 0;

    this.#drag = {
      dir: hit.dir,
      // The running turn's pivot, not the corner under the finger. Swapping corners
      // mid-flight swings the crease across the sheet in a single frame.
      cornerY: resumed ? resumed.cornerY : hit.cornerY,
      px: resumed ? resumed.px : rawX,
      py: resumed ? resumed.py : local.y,
      p: resumed ? resumed.p : 0,
      /*
       * The caught fold carries on from where it was and then follows the finger's
       * *movement*, one to one, rather than jumping to wherever the finger happens to be.
       *
       * It has to be one or the other, because there is no position that is both: the
       * flying sheet's corner is somewhere across the spread and the finger is at the
       * book's edge. Snapping the sheet to the finger is the same one-frame discontinuity
       * this change exists to remove, only moved from the press to the first move.
       *
       * The cost is that a large offset can put the far end of the travel out of reach — a
       * sheet caught at p = 0.6 cannot always be pushed the whole way back to flat. It can
       * always be pushed below COMMIT_AT, which springs it back, so the gesture is never
       * trapped, only shortened.
       */
      offsetX: resumed ? resumed.px - rawX : 0,
      offsetY: resumed ? resumed.py - local.y : 0,
      resumed: resumed !== null,
      moved: false,
      lastClientX: clientX,
      lastTime: performance.now(),
      velocity: 0,
    };

    if (resumed) {
      this.#emit({
        dir: this.#drag.dir,
        cornerY: this.#drag.cornerY,
        px: this.#drag.px,
        py: this.#drag.py,
        p: this.#drag.p,
        dragging: true,
        peel: false,
      });
    } else {
      this.#emit(null);
    }
    this.#cancelPeel();
    return true;
  }

  pointerMove(local: Point, bookW: number, clientX: number): void {
    const drag = this.#drag;
    if (!drag) return;

    const { w } = this.#options.size;
    const pageX = drag.dir > 0 && bookW > w ? w : 0;
    // The offsets are zero for every drag that started on a page at rest, which is nearly
    // all of them; they are non-zero only when this press caught a turn in flight, and
    // `pointerDown` records why the fold tracks movement rather than position in that case.
    const rawX = clamp(local.x - pageX + drag.offsetX, -w, 2 * w);

    if (!drag.moved && Math.abs(clientX - drag.lastClientX) > TAP_SLOP) {
      drag.moved = true;
    }

    const now = performance.now();
    const dt = now - drag.lastTime;
    if (dt > 0) {
      // Exponential smoothing: a single jittery frame should not read as a flick.
      drag.velocity = 0.7 * drag.velocity + 0.3 * ((clientX - drag.lastClientX) / dt);
      drag.lastClientX = clientX;
      drag.lastTime = now;
    }

    const bound = bind(
      { x: rawX, y: local.y + drag.offsetY },
      drag.cornerY,
      drag.dir,
      this.#options.size,
    );
    drag.px = bound.x;
    drag.py = bound.y;
    drag.p = clamp(progressFrom(bound.x, drag.dir, this.#options.size), 0, 1);

    this.#emit({
      dir: drag.dir,
      cornerY: drag.cornerY,
      px: drag.px,
      py: drag.py,
      p: drag.p,
      dragging: true,
      peel: false,
    });
  }

  pointerUp(): void {
    const drag = this.#drag;
    this.#drag = null;
    if (!drag) return;

    // A tap on a corner is a page turn — it got this far, so it was a corner.
    if (!drag.moved) {
      /*
       * Unless the press caught a turn in flight, in which case the sheet is already part
       * of the way over and the tap means "yes, carry on". Sending it through `go` would
       * restart from flat — the same snap `pointerDown` stopped doing, one event later —
       * and `go`'s ease-*in*, chosen for a page nobody has touched, is the wrong curve for
       * a page that is already moving. Continues to p = 1 like every other settle: nothing
       * here shortens the turn, which is the mistake `#settle` records at length.
       *
       * Keyed off `drag.resumed` rather than `drag.p > 0`, because a press that wobbles a
       * few pixels short of TAP_SLOP is still a tap and has a small non-zero progress; it
       * must keep the unprompted curve.
       */
      if (drag.resumed) {
        const flipMs = this.#flipMs();
        this.#settle({
          from: drag.p,
          to: 1,
          duration: this.#ms(clamp((1 - drag.p) * flipMs * 1.3, 200, flipMs)),
          dir: drag.dir,
          cornerY: drag.cornerY,
          fromY: drag.py,
          easing: "out",
        });
        return;
      }
      this.#emit(null);
      this.go(drag.dir);
      return;
    }

    this.#suppressClick = true;

    const flick = drag.dir > 0 ? -drag.velocity : drag.velocity;
    const commit = drag.p > COMMIT_AT || flick > FLICK_AT;
    const target = commit ? 1 : 0;
    const flipMs = this.#flipMs();

    // A hard flick should finish fast; a slow release near the threshold should
    // take its time. Both stay inside sane bounds.
    const duration = this.#ms(
      clamp((Math.abs(target - drag.p) * flipMs * 1.3) / (1 + Math.abs(flick)), 200, flipMs),
    );

    this.#settle({
      from: drag.p,
      to: target,
      duration,
      dir: drag.dir,
      cornerY: drag.cornerY,
      fromY: drag.py,
      easing: "out",
    });
  }

  cancelDrag(): void {
    if (!this.#drag) return;
    const { dir, cornerY, p, py } = this.#drag;
    this.#drag = null;
    this.#settle({ from: p, to: 0, duration: this.#ms(240), dir, cornerY, fromY: py, easing: "out" });
  }

  // — two-finger swipe ————————————————————————————————

  /**
   * Horizontal wheel deltas, as produced by a trackpad swipe.
   *
   * The caller must attach this to a **non-passive** wheel listener; frameworks
   * register wheel handlers passively by default, which makes preventDefault a
   * no-op and lets the browser's back-swipe eat the gesture.
   *
   * @param span  Pixels of scroll that equal one full turn.
   * @returns true if the gesture was consumed and should be preventDefault'd.
   */
  wheel(deltaX: number, deltaY: number, span: number): boolean {
    if (this.#drag) return false;
    if (Math.abs(deltaX) <= Math.abs(deltaY) || Math.abs(deltaX) < 0.5) return false;

    /*
     * A turn already in flight is not this gesture's to take over, and nothing in the
     * tail of a swipe gets to act on the page.
     *
     * `#wheel` is non-zero only while this swipe is itself driving the fold, so a zero
     * here with a turn in progress means something else owns the page: a released drag, a
     * button, an arrow key, or — most often — this same swipe's own settle. A peel is
     * excluded because a lifted corner is emitted as a turn: treating it as one would
     * make every swipe fail whenever the cursor happened to be resting near a corner.
     *
     * This is the third behaviour tried here and the first that is simply true to the
     * gesture. Originally the event cancelled the running tween and drove its own fold,
     * which threw away the commit along with the direction — a trackpad's momentum keeps
     * delivering events for a few hundred milliseconds after the fingers lift and their
     * horizontal sign can flip, so a tail event turned the page back the way it came.
     * Then the tail was allowed to queue one turn per gesture instead, which flipped two
     * pages at once: real momentum mostly continues in the *same* direction and outlasts
     * `WHEEL_IDLE_MS`, so the settle committed one page and the tail queued another.
     *
     * So the tail is swallowed — but not everything arriving in that window is a tail, and
     * simply ignoring all of it measured at half the reader's flicks lost when riffling at
     * three a second. The two are distinguishable, and by something physical rather than a
     * threshold picked by feel: momentum only ever decays. It is a decelerating object.
     * A fresh flick is the hand putting energy back in, so its first event is larger than
     * the one before it, and nothing in a tail ever is. An event that accelerates is
     * therefore a new gesture and queues a turn exactly as a key press would; everything
     * that decays is the previous gesture still finishing, and does nothing.
     *
     * Acceleration is only half of it, and the half that took longest to see. It says
     * where a gesture *starts*; it cannot stop one gesture from acting twice. A flick
     * whose first event queues a turn is still delivering events when that turn ends, and
     * the later ones then find the page free and start driving a fold of their own — one
     * flick, two pages, at a timing the browser harness happened not to hit. Replayed
     * against the controller alone it turned seven pages for six flicks.
     *
     * So a gesture is also spent once it has caused a turn, and stays spent until the
     * events stop arriving. The two rules cover each other's blind spot: the idle deadline
     * says when a gesture is over, and acceleration says whether whatever arrives after it
     * is a hand or the last of the momentum.
     *
     * Swallowed either way rather than passed on, because returning false lets Chrome
     * claim the gesture as a back-navigation, which leaves the spread just as surely.
     */
    const magnitude = Math.abs(deltaX);
    // Generous margins: a tail is not perfectly smooth, and mistaking jitter for a flick
    // is the failure that turns two pages.
    const accelerating = magnitude > this.#wheelLast * 1.6 + 4;
    this.#wheelLast = magnitude;
    // Every event, driving or not, pushes back the moment this gesture counts as over.
    if (this.#wheelEndTimer) clearTimeout(this.#wheelEndTimer);
    this.#wheelEndTimer = setTimeout(() => {
      this.#wheelEndTimer = null;
      this.#wheelSpent = false;
      /*
       * `#wheelLast` is deliberately *not* cleared here, and this is the one line in the
       * file most likely to be tidied up by someone reading it as an oversight.
       *
       * Momentum arrives after this deadline — that is what makes a timer alone unable to
       * see it. Zeroing the magnitude here would make the tail's first event, however
       * small, register as an acceleration against nothing, queue a turn, and turn two
       * pages for one flick. Which is the bug this whole mechanism exists to fix.
       */
    }, WHEEL_IDLE_MS);

    // `#settling` for the same reason `go` consults it: a turn decided in this task has no
    // `#turn` until its first frame paints, and a swipe arriving in that gap would sail
    // past this guard and cancel a tween that had not started drawing yet.
    const busy =
      this.#settling || (this.#turn !== null && !this.#turn.peel && this.#wheel === 0);
    if (busy) {
      const wanted: Direction = deltaX > 0 ? 1 : -1;
      // `?.` rather than `!`: with `#settling` in the guard above, `busy` can now be true
      // in the one frame before the tween paints, and there is no `#turn` to read a
      // direction from yet. Swallowing without queueing is the conservative half of the
      // trade — a flick lost inside a 16ms window, against a tween cancelled outright.
      if (!this.#wheelSpent && accelerating && wanted === this.#turn?.dir) {
        this.#queue = clamp(this.#queue + wanted, -QUEUE_CAP, QUEUE_CAP);
        this.#wheelSpent = true;
      }
      return true;
    }
    // Spent, but the page has since come free: the remainder of the swipe must not start
    // a second fold. This is the seventh page of six flicks.
    if (this.#wheelSpent) return true;

    this.#stopTween();

    const next = clamp(this.#wheel + deltaX / span, -1.4, 1.4);
    const dir: Direction = next > 0 ? 1 : -1;
    if (!this.#canTurn(dir)) {
      this.#wheel = 0;
      /*
       * Swallowed, like everything else this method declines to act on — this one branch
       * used to contradict the reasoning set out forty lines above by returning false.
       *
       * "There is nothing to turn here" reads as "not ours", but the caller only calls
       * preventDefault when this returns true, and Chrome takes an unprevented horizontal
       * wheel as a back-navigation. So the one place a reader swipes hardest and most
       * repeatedly — the end of the book, where the page has stopped responding — was the
       * one place the gesture left the book entirely. Refusing to turn a page and handing
       * the gesture to the browser are separate decisions, and only the first one belongs
       * to the boundary.
       */
      return true;
    }

    this.#wheel = next;
    const p = clamp(Math.abs(next), 0, 1);
    const { h } = this.#options.size;

    this.#emit({
      dir,
      cornerY: h,
      px: cornerX(p, dir, this.#options.size),
      py: arcY(p, h),
      p,
      dragging: true,
      peel: false,
    });
    this.#cancelPeel();

    if (this.#wheelTimer) clearTimeout(this.#wheelTimer);
    this.#wheelTimer = setTimeout(() => this.#settleWheel(), WHEEL_IDLE_MS);
    return true;
  }

  #settleWheel(): void {
    const turn = this.#turn;
    const reachedEnd = Math.abs(this.#wheel) > 0.999;
    this.#wheel = 0;
    if (!turn) return;

    this.#settle({
      from: turn.p,
      to: turn.p > WHEEL_COMMIT_AT || reachedEnd ? 1 : 0,
      duration: this.#ms(Math.max(200, this.#flipMs() * 0.6)),
      dir: turn.dir,
      cornerY: turn.cornerY,
      fromY: turn.py,
      easing: "out",
    });
  }

  // — hover peel ————————————————————————————————————

  /**
   * Lift a corner slightly when the pointer approaches it.
   *
   * Measured as radial distance to the corner point itself, not proximity to
   * the edge — otherwise the whole outer edge arms the peel and it feels
   * twitchy rather than intentional.
   */
  hover(local: Point, bookW: number): PeelCorner {
    if (this.#drag) return null;
    // A real turn owns the page and must not be disturbed. A peel, though, is
    // itself a turn — bailing out on it would strand the corner lifted forever,
    // because every later hover would see a turn in progress and return here.
    if (this.#turn && !this.#peel) return null;

    const hit = this.#cornerAt(local, bookW, GRAB_RADIUS);
    if (!hit) {
      this.#retractPeel();
      return null;
    }

    if (this.#peel?.corner !== hit.corner) {
      this.#peel = {
        corner: hit.corner,
        dir: hit.dir,
        cornerY: hit.cornerY,
        // Carry whatever height the previous corner had reached, so moving
        // between two corners hands over rather than restarting from flat.
        p: this.#peel?.p ?? 0,
        target: -1,
      };
    }
    /*
     * Announced outside that guard, because "the peel object already names this corner"
     * and "the cursor has already been told about this corner" are not the same question.
     *
     * Leaving a corner fires `onPeel(null)` immediately while `#peel` stays alive for the
     * length of its drop tween. A pointer that came back to the same corner inside that
     * window matched `#peel.corner`, skipped the announcement, and lifted the corner again
     * with the peel cursor off — a corner visibly raised under an ordinary arrow, and no
     * further event to correct it until the pointer left the radius again. `#setPeel`
     * ignores a repeat of whatever it last sent, so calling it on every hover costs one
     * comparison.
     */
    this.#setPeel(hit.corner);
    this.#tweenPeel(PEEL_PROGRESS);
    return hit.corner;
  }

  /** Lower the lifted corner, if there is one. */
  #retractPeel(): void {
    if (!this.#peel) return;
    this.#setPeel(null);
    this.#tweenPeel(0);
  }

  /**
   * Ease the lifted corner toward `target`, resting there.
   *
   * Deliberately not `#settle`, which always finishes by clearing the fold —
   * a peel has to hold its height until the pointer leaves.
   */
  #tweenPeel(target: number): void {
    const peel = this.#peel;
    if (!peel || peel.target === target) return;
    peel.target = target;

    cancelAnimationFrame(this.#peelRaf);
    const from = peel.p;
    const size = this.#options.size;
    // Proportional to the distance left, so an interrupted peel does not slow
    // to a crawl over the last few percent.
    const span = Math.abs(target - from) / PEEL_PROGRESS;
    const duration = this.#ms((target > from ? PEEL_IN_MS : PEEL_OUT_MS) * span);
    const t0 = performance.now();

    const step = (now: number) => {
      const k = duration > 0 ? Math.min(1, (now - t0) / duration) : 1;
      const p = from + (target - from) * (1 - (1 - k) ** 3);
      peel.p = p;

      if (k >= 1 && target === 0) {
        this.#peel = null;
        this.#emit(null);
        return;
      }

      this.#emit({
        dir: peel.dir,
        cornerY: peel.cornerY,
        px: cornerX(p, peel.dir, size),
        py: arcY(p, peel.cornerY),
        p,
        dragging: false,
        peel: true,
      });
      if (k < 1) this.#peelRaf = requestAnimationFrame(step);
    };
    this.#peelRaf = requestAnimationFrame(step);
  }

  /** Drop the peel immediately — a real turn is taking the page over. */
  #cancelPeel(): void {
    cancelAnimationFrame(this.#peelRaf);
    if (!this.#peel) return;
    this.#peel = null;
    this.#setPeel(null);
  }

  clearHover(): void {
    if (this.#drag) return;
    if (this.#turn && !this.#peel) return;
    this.#retractPeel();
    if (!this.#peel) this.#emit(null);
    this.#setPeel(null);
  }

  destroy(): void {
    this.#stopTween();
    cancelAnimationFrame(this.#peelRaf);
    this.#peel = null;
    this.#peelShown = null;
    if (this.#wheelTimer) clearTimeout(this.#wheelTimer);
    this.#wheelTimer = null;
    // Both wheel timers, not just the settle one. This one fires up to WHEEL_IDLE_MS after
    // the last event, so a book torn down mid-swipe left a callback holding the controller
    // alive to touch state nobody was reading any more.
    if (this.#wheelEndTimer) clearTimeout(this.#wheelEndTimer);
    this.#wheelEndTimer = null;
    this.#wheelSpent = false;
    this.#drag = null;
    this.#turn = null;
    this.#queue = 0;
  }

  // — internals ————————————————————————————————————

  /**
   * A duration, or almost none if less motion was asked for.
   *
   * Applied at every site that animates rather than by returning a small `flipMs`, because
   * the other durations are not derived from it: a queued turn floors at 340ms, a released
   * drag at 200ms, a spring-back is a flat 240ms, a wheel settle takes 60% of the flip, and
   * the corner peel has its own pair. Shrinking `flipMs` alone would have satisfied the
   * accessibility check — which drives an arrow key — while leaving a drag, a swipe and a
   * cancelled gesture animating for a fifth of a second each.
   *
   * 1ms rather than 0: the settle runs one frame, reaches the end of its curve, and commits
   * there. At 0 the same thing happens, but a duration of zero invites a division somewhere
   * later that has to remember to guard itself.
   */
  #ms(duration: number): number {
    return this.#options.reduceMotion?.() ? REDUCED_MS : duration;
  }

  #flipMs(): number {
    return Math.round(this.#options.flipMs?.() ?? 900);
  }

  #canTurn(dir: Direction): boolean {
    const index = dir > 0 ? this.#options.currentLeaf() : this.#options.currentLeaf() - 1;
    return index >= 0 && index < this.#options.leafCount();
  }

  #emit(turn: TurnState | null): void {
    this.#turn = turn;
    this.#options.onTurn(turn);
  }

  /**
   * Tell the owner which corner is lifted — once per change, not once per call.
   *
   * The de-duplication is what lets `hover` announce unconditionally, which is what fixes
   * the corner that lifts back up with its cursor off. `#peelShown` holds it rather than
   * `#peel`, because `#peel` outlives the announcement by a whole retract tween.
   */
  #setPeel(corner: PeelCorner): void {
    if (this.#peelShown === corner) return;
    this.#peelShown = corner;
    this.#options.onPeel?.(corner);
  }

  #settle(spec: {
    from: number;
    to: number;
    duration: number;
    dir: Direction;
    cornerY: number;
    fromY?: number;
    /**
     * Retained as a single-member union rather than deleted.
     *
     * Every call site now passes `"out"`, because matching one product means one curve. Keeping the
     * field means a future second shape arrives as a new member and a compile error at the tween,
     * rather than as a bare boolean nobody can attribute — and it keeps the call sites saying out
     * loud which curve they expect.
     */
    easing: "out";
  }): void {
    this.#stopTween();
    this.#cancelPeel();
    // Set here, before the first frame rather than in it. `go` and `wheel` both ask
    // whether a turn is under way, and until this existed the honest answer between this
    // call and the first rAF callback was "no" — see `#settling`.
    this.#settling = true;

    const { from, to, duration, dir, cornerY, easing } = spec;
    const size = this.#options.size;
    const startY = spec.fromY ?? arcY(from, cornerY);
    const t0 = performance.now();

    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / duration);
      // `easing` is a single member today; the switch is the tween's, not the caller's, so a second
      // curve cannot be added without deciding here what it does.
      const e = easing === "out" ? 1 - (1 - k) ** EASE_OUT_POWER : k;
      const p = from + (to - from) * e;

      /*
       * The turn runs to p = 1. It used to stop at 0.93, on the belief that the
       * last few per cent happened where nothing was visible — and that belief was
       * wrong in a way worth recording, because the same mistake is easy to make
       * again.
       *
       * At p = 0.93 the folded sheet has *not* arrived. Its far edge is still one
       * page-width times 0.07 short of where it comes to rest, and the page it is
       * covering still shows a strip of the spread being left behind. Measured on
       * the running book by reading the reflection the renderer wrote, frame by
       * frame: the turn was cut off after 417ms of a 700ms tween while the edge was
       * still travelling 20px per frame, and the sheet then jumped the remaining
       * 116px in one frame. Not a page that lands — a page that stops short and
       * teleports.
       *
       * The original measurement said the pixels stopped changing near the end. It
       * was taken with a screencast, which drops frames under load; two frames
       * arriving as one is indistinguishable from a large change, and a frame that
       * never arrives is indistinguishable from no change at all. Anything claiming
       * a fold is or is not moving needs an instrument sampled at the renderer's own
       * cadence — a rAF loop reading the matrix — not a stream of screenshots.
       */
      if (k < 1) {
        this.#emit({
          dir,
          cornerY,
          px: cornerX(p, dir, size),
          // Ease the corner's height from where it actually was, so a release
          // mid-drag does not snap the corner to the synthetic arc.
          py: startY + (arcY(p, cornerY) - startY) * e,
          p,
          peel: false,
          dragging: false,
        });
        this.#raf = requestAnimationFrame(step);
        return;
      }

      // Cleared before anything downstream runs. `onCommit` and `#drain` both call back
      // into the controller, and a stale `#settling` would make `go` queue the next turn
      // against a tween that had already finished.
      this.#settling = false;
      if (to === 1) {
        this.#emit(null);
        this.#options.onCommit(dir);
      } else {
        this.#emit(null);
      }
      this.#drain();
    };

    this.#raf = requestAnimationFrame(step);
  }

  /**
   * Stop the settle tween, if one is running.
   *
   * The handle and the flag have to move together, and three call sites cancelled the
   * frame while leaving `#settling` set — which would make `go` queue every later turn
   * behind a tween that had already been thrown away, the same silent-queue failure the
   * peel exclusion in `go` exists to prevent.
   */
  #stopTween(): void {
    cancelAnimationFrame(this.#raf);
    this.#raf = 0;
    this.#settling = false;
  }

  /*
   * There used to be a `#draining` flag here, set around this call so `go` could tell a queued
   * turn from a lone one and give them different durations. Both durations are now one, so the
   * only reader went away and the flag went with it — the decrement below is the whole job.
   */
  #drain(): void {
    if (!this.#queue) return;
    const dir: Direction = this.#queue > 0 ? 1 : -1;
    this.#queue -= dir;
    this.go(dir);
  }
}
