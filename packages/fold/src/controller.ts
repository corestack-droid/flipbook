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

    if (this.#turn) {
      this.#queue = clamp(this.#queue + dir, -QUEUE_CAP, QUEUE_CAP);
      return;
    }

    if (!this.#canTurn(dir)) {
      this.#queue = 0;
      return;
    }

    /*
     * Queued turns run faster so a burst feels like riffling, not a slideshow.
     *
     * A single unprompted turn runs *longer* than `flipMs`, which looks wrong until
     * the two paths are compared end to end. A wheel turn is not a tween: the page
     * tracks the scroll for as long as the scroll lasts — usually 400-700ms — and only
     * then settles, over `flipMs * 0.6`. So the motion a reader actually sees is
     * comfortably past 900ms. A click had `flipMs` flat, 700ms, and every millisecond
     * of it was tween. Matching the *number* is what made them feel unmatched.
     *
     * 1.35 puts a clicked turn at ~945ms against a wheel turn's ~900-1100ms. It is a
     * judgement about the middle of a range, not a measurement of a single truth —
     * scroll gestures vary — so this is the dial to move if it wants to be brisker.
     */
    const duration = this.#ms(
      this.#queue
        ? Math.max(340, this.#flipMs() * 0.64)
        : Math.round(this.#flipMs() * 1.35),
    );

    this.#settle({
      from: 0,
      to: 1,
      duration,
      dir,
      cornerY: cornerY ?? this.#options.size.h,
      /*
       * In-out here, out everywhere else, and the difference is where the velocity
       * came from.
       *
       * A released drag and a wheel settle both continue a movement the reader is
       * already making, so they start at speed and decelerate — that is an ease-out,
       * and measuring Heyzine's turn frame by frame gives the same shape: already at
       * 76% of peak velocity on the first frame, peaking by the third.
       *
       * A button, a key or a click continues nothing. Given the same curve it leaves
       * at full speed from a standing start, which is what "it flips very fast" is
       * describing — a cubic ease-out covers half the distance in the first fifth of
       * its duration, so a 700ms turn shows most of its travel in 150ms and then
       * coasts. Beside a wheel turn, whose visible motion lasts as long as the scroll
       * plus a 420ms settle, it reads as a different mechanism rather than a faster
       * one. It is not even shorter: 700ms against 420.
       *
       * So the unprompted turn gets the ramp the gesture would have given it. The
       * earlier note here argued against easing in on the grounds that nothing about
       * a page turn hesitates — true of a page you flicked, and this is a page nobody
       * touched.
       */
      easing: "inout",
    });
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

    cancelAnimationFrame(this.#raf);
    this.#queue = 0;

    const { w } = this.#options.size;
    // In spread mode the right-hand sheet starts one page across.
    const pageX = hit.dir > 0 && bookW > w ? w : 0;

    this.#drag = {
      dir: hit.dir,
      cornerY: hit.cornerY,
      px: clamp(local.x - pageX, -w, 2 * w),
      py: local.y,
      p: 0,
      moved: false,
      lastClientX: clientX,
      lastTime: performance.now(),
      velocity: 0,
    };

    this.#emit(null);
    this.#cancelPeel();
    return true;
  }

  pointerMove(local: Point, bookW: number, clientX: number): void {
    const drag = this.#drag;
    if (!drag) return;

    const { w } = this.#options.size;
    const pageX = drag.dir > 0 && bookW > w ? w : 0;
    const rawX = clamp(local.x - pageX, -w, 2 * w);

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

    const bound = bind({ x: rawX, y: local.y }, drag.cornerY, drag.dir, this.#options.size);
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

    const busy = this.#turn !== null && !this.#turn.peel && this.#wheel === 0;
    if (busy) {
      const wanted: Direction = deltaX > 0 ? 1 : -1;
      if (!this.#wheelSpent && accelerating && wanted === this.#turn!.dir) {
        this.#queue = clamp(this.#queue + wanted, -QUEUE_CAP, QUEUE_CAP);
        this.#wheelSpent = true;
      }
      return true;
    }
    // Spent, but the page has since come free: the remainder of the swipe must not start
    // a second fold. This is the seventh page of six flicks.
    if (this.#wheelSpent) return true;

    cancelAnimationFrame(this.#raf);

    const next = clamp(this.#wheel + deltaX / span, -1.4, 1.4);
    const dir: Direction = next > 0 ? 1 : -1;
    if (!this.#canTurn(dir)) {
      this.#wheel = 0;
      return false;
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
      this.#setPeel(hit.corner);
    }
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
    cancelAnimationFrame(this.#raf);
    cancelAnimationFrame(this.#peelRaf);
    this.#peel = null;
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

  #setPeel(corner: PeelCorner): void {
    this.#options.onPeel?.(corner);
  }

  #settle(spec: {
    from: number;
    to: number;
    duration: number;
    dir: Direction;
    cornerY: number;
    fromY?: number;
    easing: "out" | "inout";
  }): void {
    cancelAnimationFrame(this.#raf);
    this.#cancelPeel();

    const { from, to, duration, dir, cornerY, easing } = spec;
    const size = this.#options.size;
    const startY = spec.fromY ?? arcY(from, cornerY);
    const t0 = performance.now();

    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / duration);
      const e =
        easing === "out"
          ? 1 - (1 - k) ** 3
          : k < 0.5
            ? 4 * k * k * k
            : 1 - (-2 * k + 2) ** 3 / 2;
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

  #drain(): void {
    if (!this.#queue) return;
    const dir: Direction = this.#queue > 0 ? 1 : -1;
    this.#queue -= dir;
    this.go(dir);
  }
}
