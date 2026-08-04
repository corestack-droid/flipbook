import {
  FoldController,
  foldGeom,
  originFor,
  type Direction,
  type PageSize,
  type Point,
  maxLeaf,
  spreadAt,
  leafForPage,
  firstVisiblePage,
  type TurnState,
} from "@flipbook/fold";
import type { Manifest } from "@flipbook/core";
import { buildPage, type PageElements } from "./pages.js";
import { PerfMonitor } from "./perf.js";

/**
 * The book: layer stack, scaling, pointer plumbing.
 *
 * Only four page slots ever exist — left, right, under and flap — regardless of
 * how long the document is. A 500-page PDF costs the same DOM as a 10-page one;
 * the alternative visibly stutters once page content re-renders during a drag.
 */

export interface BookOptions {
  manifest: Manifest;
  container: HTMLElement;
  onNavigate: (index: number) => void;
  onChange: () => void;
  /**
   * A sheet finished turning.
   *
   * Distinct from `onChange`, which also fires on resize and on a jump from the
   * contents panel — neither of which is a page being turned.
   */
  onTurnEnd?: (dir: Direction) => void;
  /**
   * The reader asked to magnify by pinching or double-clicking the page.
   *
   * The book knows how to scale itself but not what a zoom *means* to the rest of
   * the viewer — the toolbar icon, the vector re-render, the `is-zoomed` class —
   * so a gesture asks rather than acts. `ms` is 0 for a pinch, which tracks the
   * fingers directly and must not be tweened on top.
   */
  onZoomGesture?: (factor: number, ms: number) => void;
  /**
   * The book started or stopped moving.
   *
   * Edge-triggered, not per frame — `onTurn` fires sixty times a second and a
   * consumer that has to de-duplicate that is a consumer that will forget to.
   *
   * A hover peel does not count. It lifts a corner without turning anything, and
   * pausing a video because somebody's cursor drifted near the edge of the page
   * would be its own bug.
   */
  onMotion?: (moving: boolean) => void;
  flipMs?: number;
}

type SlotRole = "left" | "right" | "under" | "flap";

/**
 * How each named effect is presented.
 *
 * The controller supplies direction, progress and the tween for all of them —
 * only the painting differs. That is why adding an effect is a `case`, not a
 * second animation system.
 *
 * `album` and `notebook` are bound spreads like `magazine`; they differ in
 * paper treatment (see the stylesheet), not in motion.
 */
const EFFECT_MODE = {
  magazine: "fold",
  book: "fold",
  album: "fold",
  notebook: "fold",
  slideshow: "slide",
  cards: "cards",
  coverflow: "coverflow",
  onepage: "onepage",
} as const;

export type PresentMode = (typeof EFFECT_MODE)[keyof typeof EFFECT_MODE];

/** Everything but a bound spread reads as one page at a time. */
const SINGLE_PAGE_MODES = new Set<PresentMode>(["slide", "cards", "coverflow", "onepage"]);
/**
 * At or above this ratio a leaf is landscape, and pairing two of them makes a strip
 * rather than a book. Square-ish pages still pair.
 */
const LANDSCAPE_LEAF = 1.2;

/** The shape of a typical page, ignoring an odd cover at either end. */
function medianAspect(pages: { width: number; height: number }[]): number {
  const ratios = pages
    .filter((p) => p.height > 0 && p.width > 0)
    .map((p) => p.width / p.height)
    .sort((a, b) => a - b);
  return ratios.length > 0 ? ratios[Math.floor(ratios.length / 2)] : 0.7071;
}

/** Below this viewport width a spread is unreadable; drop to one page. */
const SPREAD_MIN_WIDTH = 980;
/**
 * How many built pages to keep before evicting the least recent.
 *
 * Split across four slot roles, so this is roughly six spreads' worth. Keeping
 * them costs a little DOM and saves rebuilding — and a rebuilt page re-runs the
 * fade-in even when its image is cached.
 */
const POOL_LIMIT = 24;
/**
 * How much of the turn the flap's gloss and cast shadow take to fade away.
 *
 * Everything that exists only while a sheet is in flight has to be gone by the frame
 * it lands, or removing it at the commit is a step. Measured before this existed: a
 * uniform ~4 grey-level shift across the whole page as the gloss vanished, plus a
 * spike at each edge as the shadow did. So both run to zero at p = 1, over the last
 * this-much of the turn.
 */
const GLOSS_FADE = 0.15;

export class Book {
  readonly #manifest: Manifest;
  readonly #container: HTMLElement;
  readonly #onNavigate: (index: number) => void;
  readonly #onChange: () => void;
  readonly #onZoomGesture: BookOptions["onZoomGesture"];
  readonly #onMotion: BookOptions["onMotion"];
  /** Last value handed to `onMotion`, so only changes are reported. */
  #moving = false;
  /** Whether rest has been announced for the current spread. */
  #rested = false;
  #restRaf = 0;
  readonly #size: PageSize;
  readonly #controller: FoldController;

  #frame!: HTMLElement;
  #zoomRaf = 0;
  /** Live pan gesture while magnified: where it began, and the scroll then. */
  #pan: { x: number; y: number; left: number; top: number } | null = null;
  #sheet!: HTMLElement;
  #inner!: HTMLElement;
  #slots!: Record<"under" | "left" | "right" | "flap", HTMLElement>;
  #flapMirror!: HTMLElement;
  #flapGloss!: HTMLElement;
  #flapFace!: HTMLElement;
  #edges!: Record<"left" | "right", HTMLElement>;

  /**
   * Built pages, keyed by `role:index`.
   *
   * Keyed by role as well as index because in single-page mode the under-page
   * and the flap resolve to the same page, and one element cannot occupy two
   * slots — it would silently vanish from the first.
   */
  #pool = new Map<string, PageElements>();
  /** Page indices already requested, so prefetch never re-issues them. */
  #warmed = new Set<number>();
  #leaf = 0;
  /** The page asked for at `start()`, until the viewport is known. */
  #startPage: number | null = null;
  #turn: TurnState | null = null;
  #scale = 1;
  /** Magnification relative to the fitted size. 1 is "fits the stage". */
  #zoom = 1;
  #viewport = { w: 0, h: 0 };
  /** Structural signature of the last synced frame; see #syncStructure. */
  #structureKey = "";
  #glossAngle = Number.NaN;
  /** Last clip written to each paper stack, so an unchanged frame writes nothing. */
  #edgeClip: { l: string; r: string } = { l: "", r: "" };
  #flapLift = Number.NaN;
  /** Cached container rect — reading it forces layout. */
  #rect: DOMRect | null = null;
  #resizeObserver: ResizeObserver | null = null;
  /** The layout pass, kept so a setting that changes the layout can ask for one. */
  #remeasure: (() => void) | null = null;
  /** Pending warm-up, so it can be cancelled on destroy or pushed back by a turn. */
  #warmIdle = 0;
  #warmTimer = 0;
  #detachWheel: (() => void) | null = null;
  #detachScroll: (() => void) | null = null;
  #perf: PerfMonitor;

  constructor(options: BookOptions) {
    this.#manifest = options.manifest;
    this.#container = options.container;
    this.#onNavigate = options.onNavigate;
    this.#onChange = options.onChange;
    this.#onZoomGesture = options.onZoomGesture;
    this.#onMotion = options.onMotion;

    /*
     * Design units come from the document's own geometry rather than a hard-coded page
     * size — but from the *typical* page, not the first one.
     *
     * Page one is a cover, and a cover is the page most likely to be a different shape
     * from the rest. A print export whose cover is a single leaf and whose interiors are
     * spreads sized the whole book to the cover, and every interior page then letterboxed
     * inside a frame the wrong shape for it, with the blurred placeholder showing through
     * around the edges. The median is unmoved by one odd page at either end.
     */
    const height = 900;
    const aspect = medianAspect(options.manifest.pages);
    this.#size = { w: Math.round(height * aspect), h: height };

    this.#perf = new PerfMonitor(options.container);

    this.#controller = new FoldController({
      size: this.#size,
      leafCount: () => this.leafCount,
      currentLeaf: () => this.#leaf,
      flipMs: () => options.flipMs ?? 700,
      /*
       * Asked per turn, not cached: someone can change the setting while a book is open, and
       * a reader who turns it on mid-document should not have to reload to be listened to.
       *
       * `flipMs` is left alone deliberately. The default turn is unchanged for everyone who
       * has not asked for less motion, and the controller collapses its own durations — the
       * queued-turn floor, the released drag, the spring-back, the wheel settle, the corner
       * peel — none of which are derived from `flipMs`.
       */
      reduceMotion: () =>
        typeof matchMedia === "function" &&
        matchMedia("(prefers-reduced-motion: reduce)").matches,
      onTurn: (turn) => {
        this.#turn = turn;
        this.#reportMotion(turn !== null && !turn.peel);
        this.#paint();
        // `dragging` is what tells a dropped frame from a pause: a tween asks for a
        // frame every vsync, a drag only when the pointer moves.
        if (turn) this.#perf.sample(!turn.dragging);
        else this.#perf.report();
      },
      // The only affordance for the grab gesture, so the cursor has to follow it.
      onPeel: (corner) => {
        this.#container.classList.toggle("has-peel", corner !== null);
      },
      onCommit: (dir) => {
        this.#perf.report();
        options.onTurnEnd?.(dir);
        this.#leaf = clamp(this.#leaf + dir, 0, this.leafCount);
        this.#turn = null;
        this.#paint();
        // Not here. Warming builds up to four pages — image, text layer, link
        // hotspots, overlays — and doing it inside the commit put all of that on the
        // one frame where the book lands. Measured on a Retina display: every frame of
        // a turn inside 17.6ms except this one, at 111-128ms. That single frame is what
        // reads as the middle of the book settling a moment after the rest of it.
        this.#scheduleWarm();
        this.#onChange();
        // Last, so it measures the whole landing: `report` above runs before any of this.
        this.#perf.commitDone();
      },
    });

    this.#build();
  }

  /**
   * Begin measuring and painting.
   *
   * Deliberately separate from the constructor: the first measure fires
   * `onChange`, and a constructor that calls back into its owner runs before
   * the owner has finished assigning the reference it is handed.
   */
  start(pageIndex = 0): void {
    // Remembered, not resolved. Which leaf shows a given page depends on whether
    // the book is a spread, and that depends on the viewport — which has not been
    // measured yet at this point, so `this.spread` is still false here whatever
    // the window size.
    //
    // Resolving it now was an off-by-one on every deep link into a spread:
    // `leafForPage(3, …, false)` is leaf 3, the observer then turned the spread
    // on, and leaf 3 in a spread is pages 5 and 6 — so `#page=4` opened on pages
    // 6–7. It is resolved in the first `measure()` instead, once `spread` is true.
    this.#startPage = clamp(pageIndex, 0, Math.max(0, this.#manifest.pageCount - 1));
    this.#observeSize();
  }

  // — public surface ————————————————————————————————

  get mode(): PresentMode {
    return EFFECT_MODE[this.#manifest.theme.effect] ?? "fold";
  }

  get spread(): boolean {
    // Effects like slideshow and coverflow are one page at a time by definition;
    // no setting overrides what the effect *is*.
    if (SINGLE_PAGE_MODES.has(this.mode)) return false;

    const disposition = this.#manifest.theme.disposition ?? "adaptive";
    // Taken literally, because the label says always. Somebody who sets this on a
    // landscape document has looked at both and chosen.
    if (disposition === "double") return true;
    if (disposition === "single") return false;

    if (this.#viewport.w < SPREAD_MIN_WIDTH) return false;
    /*
     * Adaptive: pair up portrait leaves, show landscape ones alone.
     *
     * A spread is twice as wide as a leaf, so two 1.78 slides side by side is a 3.6
     * strip — in a normal window that leaves the pages small with empty bands above and
     * below, while one slide fills it. Two portrait leaves make an ordinary open book
     * and should stay paired.
     */
    return this.#size.w / this.#size.h < LANDSCAPE_LEAF;
  }

  /**
   * Lay out again after something other than a resize changed the layout.
   *
   * Page disposition is the case: switching between one page and a spread changes how
   * many leaves there are, so the leaf currently displayed no longer means the same
   * thing. The visible page is held across the change rather than the leaf number, or
   * turning a spread off would jump the reader to a different part of the document.
   */
  relayout(): void {
    const page = this.currentPage;
    this.#startPage = Math.max(0, page);
    this.#remeasure?.();
  }

  /**
   * Rebuild one page from the manifest.
   *
   * For live editing. Pages are cached in `#pool` and reused across turns, so
   * changing what a page contains has no effect until the cached element is
   * thrown away — and `#structureKey` has to be cleared too, or `#syncStructure`
   * decides nothing changed and never re-fills the slots.
   */
  invalidatePage(index: number): void {
    for (const key of [...this.#pool.keys()]) {
      if (key.endsWith(`:${index}`)) this.#pool.delete(key);
    }
    this.#structureKey = "";
    this.#paint();
    this.#onChange();
  }

  /** The largest reachable leaf. See `@flipbook/fold`'s pagination tests. */
  get leafCount(): number {
    return maxLeaf(this.#manifest.pageCount, this.spread);
  }

  /** 0-based index of the leftmost visible page. */
  get currentPage(): number {
    return firstVisiblePage(this.#leaf, this.spread);
  }

  /**
   * True when this leaf shows one page rather than a pair.
   *
   * Covers stand alone, and so does the final page of an even-length document.
   * Rendering those as half a spread leaves a blank white slab beside the page,
   * which reads as a missing page rather than as the book opening or closing —
   * so the book narrows to a single sheet instead.
   */
  get solo(): boolean {
    if (!this.spread) return true;
    const { left, right } = spreadAt(this.#leaf, true);
    const count = this.#manifest.pageCount;
    const hasLeft = left >= 0 && left < count;
    const hasRight = right >= 0 && right < count;
    return !(hasLeft && hasRight);
  }

  /**
   * Constant for the whole spread-mode session.
   *
   * This is the coordinate basis for every gesture: `#toLocal` divides by it and
   * the controller derives the sheet's page offset from it. Keying it off `solo`
   * made the frame jump 513 → 1026 → 513 across a document, relaying out the
   * book the instant `onCommit` fired.
   */
  #bookWidth(): number {
    return this.spread ? this.#size.w * 2 : this.#size.w;
  }

  /** Where a lone page must sit so it is centred in a two-page frame. */
  #centreAt(leaf: number): number {
    if (!this.spread) return 0;
    const { left, right } = spreadAt(leaf, true);
    const count = this.#manifest.pageCount;
    const hasLeft = left >= 0 && left < count;
    const hasRight = right >= 0 && right < count;
    if (hasLeft && hasRight) return 0;
    // Only the right page exists (the cover): pull left. Only the left page
    // exists (the back): push right.
    return hasLeft ? this.#size.w / 2 : -this.#size.w / 2;
  }

  /**
   * The centring offset for right now, interpolated across a turn.
   *
   * Driven by the fold's own progress, deliberately not by a CSS transition. A
   * transition would animate the book while `#toLocal` already used the target
   * value, so for its whole duration the pointer would map to somewhere the page
   * is not — and the single moment this offset changes is the moment a drag out
   * of the cover begins, precisely when that must not happen.
   */
  #centreOffset(): number {
    const from = this.#centreAt(this.#leaf);
    if (!this.#turn) return from;
    const to = this.#centreAt(this.#leaf + this.#turn.dir);
    return from + (to - from) * this.#turn.p;
  }

  #applyCentre(): void {
    const shift = `translateX(${this.#centreOffset().toFixed(2)}px)`;
    this.#inner.style.transform = shift;
    this.#sheet.style.transform = shift;
  }

  get zoom(): number {
    return this.#zoom;
  }

  /**
   * Magnify, relative to the fitted size.
   *
   * Relative is the whole point. The first implementation set
   * `transform: scale(1.9) !important` on the frame, which *replaced* the fitted
   * scale instead of multiplying it — so on a 1440px window, where the book fits
   * at 0.81, "1.9" was really 2.35×. It also left `#toLocal` dividing by the
   * fitted scale while the element sat at another, mis-mapping every corner grab.
   *
   * Tweened in JS rather than by a CSS transition, for the same reason the fold
   * is: the scale and the scroll position have to agree on every frame. A
   * transition animates the transform while the scroll jumps to its final value,
   * and the page appears to slide in from wherever the scroll left it. Here one
   * loop moves both, so the paper stays centred the whole way.
   */
  setZoom(factor: number, ms = 260): void {
    const from = this.#zoom;
    const to = clamp(factor, 1, 3);
    if (Math.abs(to - from) < 0.001) return;

    cancelAnimationFrame(this.#zoomRaf);
    // Promoted for the duration: scaling a composited layer re-rasterises it, and
    // without a hint Chrome does that from scratch on the first frame — which is
    // one of the two blank flashes.
    this.#frame.style.willChange = "transform";
    const t0 = performance.now();

    const step = (now: number) => {
      const k = ms > 0 ? Math.min(1, (now - t0) / ms) : 1;
      // The same ease-out the fold settles with, so the two feel related.
      this.#zoom = from + (to - from) * (1 - (1 - k) ** 3);
      this.#rescale();
      this.#applyCentre();
      this.#centreScroll();
      if (k < 1) {
        this.#zoomRaf = requestAnimationFrame(step);
        return;
      }
      this.#zoom = to;
      this.#rescale();
      this.#applyCentre();
      this.#centreScroll();
      // Stay promoted while magnified. Dropping the hint tells Chrome to discard
      // the texture and raster again, which is the other blank frame — and the
      // layer is wanted anyway, because panning is what happens next. At fit it
      // goes, so an idle book is not holding a layer it has no use for.
      if (to === 1) this.#frame.style.willChange = "";
    };
    this.#zoomRaf = requestAnimationFrame(step);
  }

  /**
   * Put the paper in view.
   *
   * A magnified book is bigger than its scroller, and a flex container cannot
   * centre overflowing content — the top and left become unreachable. So the
   * stage is start-aligned while zoomed and the middle is found by scrolling.
   *
   * Centred on the *sheet*, not the frame. The frame is a constant two pages
   * wide, so on a cover or a back page half of it is empty — centring the
   * scroller on it put the actual page half a page off to one side, which on a
   * narrow window left nothing but a strip of it visible.
   */
  #centreScroll(): void {
    const scroller = this.#container.parentElement;
    if (!scroller) return;
    const paper = this.#sheet.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    // Instant, because this is called on every frame of the zoom tween. Asking
    // for a smooth scroll here would start a second animation per frame, each
    // chasing the last.
    scroller.scrollTo({
      left:
        scroller.scrollLeft +
        (paper.left + paper.width / 2) -
        (view.left + view.width / 2),
      top:
        scroller.scrollTop + (paper.top + paper.height / 2) - (view.top + view.height / 2),
      behavior: "auto",
    });
  }

  next(): void {
    this.#controller.go(1);
  }

  prev(): void {
    this.#controller.go(-1);
  }

  goTo(pageIndex: number): void {
    this.#leaf = leafForPage(pageIndex, this.#manifest.pageCount, this.spread);
    this.#turn = null;
    this.#paint();
    this.#prefetch();
    this.#onChange();
  }

  destroy(): void {
    this.#cancelWarm();
    cancelAnimationFrame(this.#restRaf);
    cancelAnimationFrame(this.#zoomRaf);
    this.#controller.destroy();
    this.#resizeObserver?.disconnect();
    this.#detachWheel?.();
    this.#detachScroll?.();
    this.#pool.clear();
  }

  // — construction ————————————————————————————————

  #build(): void {
    this.#inner = div("fb-book__inner");
    this.#slots = {
      under: div("fb-slot fb-slot--under"),
      left: div("fb-slot fb-slot--left"),
      right: div("fb-slot fb-slot--right"),
      flap: div("fb-slot fb-slot--flap"),
    };
    this.#edges = { left: div("fb-edges fb-edges--left"), right: div("fb-edges fb-edges--right") };
    this.#flapMirror = div("fb-flap__mirror");
    this.#flapGloss = div("fb-flap__gloss");
    // The flap shows the reverse face of the sheet, so its content is
    // pre-mirrored before the fold reflection is applied. Built once.
    this.#flapFace = div("fb-flap__face");
    this.#flapFace.style.transform = `translateX(${this.#size.w}px) scaleX(-1)`;
    this.#flapMirror.append(this.#flapFace);
    this.#slots.flap.append(this.#flapMirror, this.#flapGloss);
    // Prime the filter so its render surface exists before the first fold.
    // Going from `none` to a drop-shadow allocates one, and doing that on the
    // opening frame of a turn is exactly where a stall is most visible.
    this.#slots.flap.style.filter = "drop-shadow(0 0 0 rgb(38 32 22 / 0%))";

    this.#inner.append(
      div("fb-backing fb-backing--left"),
      div("fb-backing fb-backing--right"),
      // Order matters: the under-page shows through the cut in the right page,
      // and the flap sits above everything.
      this.#slots.under,
      this.#slots.left,
      this.#slots.right,
      this.#slots.flap,
    );

    // The frame carries the scale; the inner carries the clip.
    //
    // The inner has to clip, or the flap's arcing corner escapes above and
    // below the book during a turn. But the contact shadow and the page-edge
    // stacks live *outside* the book's box by definition — the edges sit at
    // `right: 100%` and `left: 100%` — so as children of the clipped box they
    // were painted and then thrown away. Neither had ever appeared on screen.
    // The paper, and the only thing carrying the book's shadow.
    //
    // The frame is a fixed two pages wide so the gesture's coordinate basis
    // never changes, which means on a solo leaf half of it is empty — a shadow
    // on the frame would outline that emptiness. This tracks the pages that
    // actually exist, and rides the same centring transform as the inner.
    this.#sheet = div("fb-sheet");

    // The page-edge stacks and the contact shadow hang off the *paper*, not the
    // frame — on a solo leaf the frame is twice the paper's width, and anchoring
    // them to it left the stack floating half a page away from the book.
    this.#sheet.append(div("fb-desk-shadow"), this.#edges.left, this.#edges.right);

    this.#frame = div("fb-book__frame");
    this.#frame.append(this.#sheet, this.#inner);
    this.#container.append(this.#frame);

    this.#bindPointer();
    this.#bindWheel();
  }

  #observeSize(): void {
    const measure = () => {
      // Zoom resizes the container deliberately — it has to, or a transformed
      // frame has no layout extent for the scroller to reach — and this observer
      // watches that very element. Feeding the inflated size back into the fit
      // was a runaway (bigger container → bigger fit → bigger container) that
      // saturated at the scale cap, which is how a "1.5×" zoom arrived as 2.43×.
      // Nothing about the fit can change while magnified, so there is nothing to
      // do but stay out of the way — reacting here would also land a second
      // layout pass in the frame the zoom happens in.
      if (this.#zoom !== 1) return;

      this.#rect = null;
      const rect = this.#container.getBoundingClientRect();
      this.#viewport = { w: rect.width, h: rect.height };

      // The first measurement is the first moment `spread` is knowable, so it is
      // the earliest the requested page can be turned into a leaf.
      if (this.#startPage !== null) {
        this.#leaf = leafForPage(this.#startPage, this.#manifest.pageCount, this.spread);
        this.#startPage = null;
      }

      this.#rescale();
      this.#paint();
      this.#prefetch();
      this.#onChange();
    };
    this.#remeasure = measure;
    this.#resizeObserver = new ResizeObserver(measure);
    this.#resizeObserver.observe(this.#container);

    // The cached rect is viewport-relative, so any scroll invalidates it — and
    // a ResizeObserver never fires for one. A drag was safe because pointerdown
    // refreshes the rect, but `hover()` used whatever was left behind, so on a
    // scrolled page the corner peel armed where the book *used to be*. The
    // comment on #toLocal claimed this was already handled; it was not.
    //
    // `capture: true` because the book can sit inside a scrolling ancestor, and
    // those scroll events do not bubble.
    const invalidate = () => {
      this.#rect = null;
    };
    window.addEventListener("scroll", invalidate, { passive: true, capture: true });
    window.visualViewport?.addEventListener("scroll", invalidate, { passive: true });
    this.#detachScroll = () => {
      window.removeEventListener("scroll", invalidate, { capture: true });
      window.visualViewport?.removeEventListener("scroll", invalidate);
    };

    measure();
  }

  #rescale(): void {
    const bookW = this.#bookWidth();
    // The inset leaves room for the page-edge stacks and the cast shadow — the edges
    // stand a few pixels proud of the paper and the shadow falls outside it, so fitting
    // the paper exactly to the box would clip both.
    //
    // Kept to what those two decorations actually occupy. It was more than twice this,
    // which on a spread meant the book stopped 64px short of the room it had; the stage
    // padding above is the deliberate margin, and this is not a second one.
    const fit = Math.min(
      Math.max(240, this.#viewport.w - (this.spread ? 64 : 32)) / bookW,
      Math.max(240, this.#viewport.h - 16) / this.#size.h,
      1.2,
    );
    // Zoom folds into the one scale everything else derives from, so `#toLocal`
    // keeps mapping the pointer correctly while magnified.
    this.#scale = fit * this.#zoom;
    // Sizing, scaling and state all live on the frame, so the decorations
    // outside the book scale with it and stylesheet rules can reach both sides
    // of the clip from one selector.
    this.#frame.style.width = `${bookW}px`;
    this.#frame.style.height = `${this.#size.h}px`;
    this.#frame.style.transform = `scale(${this.#scale.toFixed(4)})`;

    // One layout model at every zoom level.
    //
    // A transform does not change layout size, so a magnified frame overflows a
    // container that still believes it is the unscaled size, and the scroller has
    // nothing to scroll to. And flex cannot centre content larger than itself —
    // the overflow becomes unreachable.
    //
    // So the container is always at least the viewport *and* at least the scaled
    // book, and the frame is always placed at its middle in pixels. Doing this
    // only while zoomed meant the layout model *changed* at the moment of zoom,
    // which is a discontinuity no animation can cross.
    const scaledW = bookW * this.#scale;
    const scaledH = this.#size.h * this.#scale;
    const boxW = Math.max(scaledW, this.#viewport.w);
    const boxH = Math.max(scaledH, this.#viewport.h);
    this.#container.style.minWidth = `${Math.round(boxW)}px`;
    this.#container.style.minHeight = `${Math.round(boxH)}px`;
    this.#frame.style.left = `${Math.round((boxW - scaledW) / 2)}px`;
    this.#frame.style.top = `${Math.round((boxH - scaledH) / 2)}px`;
    this.#frame.classList.toggle("is-spread", this.spread);
    // A solo leaf stops being solo the moment a turn starts: the sheet is in
    // flight and both halves of the book are real. Without this the second
    // backing stays hidden through the turn and pops in on commit.
    this.#frame.classList.toggle("is-solo", this.solo && !this.#turn);
    this.#frame.dataset.mode = this.mode;

    // The paper covers only the halves that have a page on them — during a turn
    // as well as at rest.
    //
    // `!this.#turn` here meant the sheet went full width the instant a turn
    // began, so opening the cover laid a blank white page beside it for the whole
    // turn and then removed it: the white slab that flashes and vanishes.
    //
    // There is genuinely nothing to the left of a cover. The turning sheet lands
    // there carrying its own page image, and the paper appears underneath in the
    // same frame the page does — so the empty half shows the desk, which is what
    // opening a real cover exposes.
    const layout = this.#layout();
    this.#sheet.style.left = !this.spread || this.#hasPage(layout.left) ? "0" : "50%";
    this.#sheet.style.right = !this.spread || this.#hasPage(layout.right) ? "0" : "50%";

    // Which half is being vacated with nothing behind it.
    //
    // A turning page is clipped away along the crease as it lifts. Where that half
    // has an under-page the clip reveals it, which is the ordinary case. Closing
    // onto a cover it has none — so the clip revealed the flat rectangle of paper
    // behind the page, which sat there as bare white for the rest of the turn and
    // then vanished at the commit. The mirror image of the slab that opening a
    // cover produced.
    //
    // Pages carry their own paper, so the paper *behind* that half is switched off
    // and the fold's own clip does the work: what appears behind the lifting page
    // is the desk, which is what is really there.
    // Which halves get paper behind them at all.
    //
    // `.fb-backing--*` is a 50%-wide white rectangle per half, and it was only
    // ever hidden for a book sitting still on a solo page — so opening a cover
    // still painted one on the empty left half for the whole turn. Shrinking the
    // sheet fixed the sheet and left this behind: the same white slab, from a
    // different layer.
    this.#frame.dataset.paper =
      !this.spread || (this.#hasPage(layout.left) && this.#hasPage(layout.right))
        ? "both"
        : this.#hasPage(layout.left)
          ? "left"
          : "right";

    // `!turn.peel`: a corner lifted under the cursor is not a page leaving. Without
    // it, merely hovering a left corner on the second spread stripped the paper
    // from under a page still lying flat.
    this.#frame.dataset.retract =
      this.#turn && !this.#turn.peel && this.spread && !this.#hasPage(layout.under)
        ? this.#turn.dir > 0
          ? "right"
          : "left"
        : "";
    this.#applyCentre();
  }

  // — pointer plumbing ————————————————————————————

  /**
   * Convert a client point into unscaled design units.
   *
   * The container rect is cached: reading it forces a synchronous layout, and
   * this runs on every pointermove. It is invalidated whenever the book is
   * measured or the window scrolls.
   */
  #toLocal(clientX: number, clientY: number): Point {
    const rect = (this.#rect ??= this.#container.getBoundingClientRect());
    const bookW = this.#bookWidth();
    const originX = rect.left + rect.width / 2 - (bookW * this.#scale) / 2;
    const originY = rect.top + rect.height / 2 - (this.#size.h * this.#scale) / 2;
    return {
      // The page slots live inside `#inner`, which carries the centring offset,
      // so the pointer has to be mapped through it. Exact at every instant,
      // because this is the same value written to the transform on the last
      // frame — which is the whole reason that animation is in JS, not CSS.
      x: (clientX - originX) / this.#scale - this.#centreOffset(),
      y: (clientY - originY) / this.#scale,
    };
  }

  #bindPointer(): void {
    const surface = this.#container;

    surface.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      // Refresh the cached rect once per drag. Caching it across drags would
      // silently mis-map the pointer after any scroll, since only a resize
      // invalidates it.
      this.#rect = null;
      const rect = surface.getBoundingClientRect();
      this.#rect = rect;
      // Magnified, a drag pans. Turning pages by corner does not survive being
      // zoomed in — half the corners are off-screen — and moving around the page
      // is the thing you actually came here to do.
      if (this.#zoom > 1) {
        const scroller = this.#container.parentElement;
        if (scroller) {
          this.#pan = {
            x: event.clientX,
            y: event.clientY,
            left: scroller.scrollLeft,
            top: scroller.scrollTop,
          };
          surface.setPointerCapture(event.pointerId);
        }
        return;
      }

      // The controller takes the press only if it landed on a corner. Anywhere
      // else it declines, and the event goes on to do what it would otherwise
      // have done — select text, follow a link.
      const started = this.#controller.pointerDown(
        this.#toLocal(event.clientX, event.clientY),
        this.#bookWidth(),
        event.clientX,
      );
      if (started) surface.setPointerCapture(event.pointerId);
    });

    surface.addEventListener("pointermove", (event) => {
      if (this.#pan) {
        const scroller = this.#container.parentElement;
        if (scroller) {
          scroller.scrollLeft = this.#pan.left - (event.clientX - this.#pan.x);
          scroller.scrollTop = this.#pan.top - (event.clientY - this.#pan.y);
        }
        return;
      }
      if (surface.hasPointerCapture(event.pointerId)) {
        this.#controller.pointerMove(
          this.#toLocal(event.clientX, event.clientY),
          this.#bookWidth(),
          event.clientX,
        );
        return;
      }
      if (this.#zoom === 1) {
        this.#controller.hover(
          this.#toLocal(event.clientX, event.clientY),
          this.#bookWidth(),
        );
      }
    });

    const release = (event: PointerEvent) => {
      if (surface.hasPointerCapture(event.pointerId)) {
        surface.releasePointerCapture(event.pointerId);
      }
      if (this.#pan) {
        this.#pan = null;
        return;
      }
      this.#controller.pointerUp();
    };
    surface.addEventListener("pointerup", release);
    surface.addEventListener("pointercancel", release);
    surface.addEventListener("pointerleave", () => this.#controller.clearHover());

    // Swallow the click that follows a drag, so dragging across a link does not
    // also follow it.
    surface.addEventListener(
      "click",
      (event) => {
        if (this.#controller.consumeClickSuppression()) {
          event.stopPropagation();
          event.preventDefault();
        }
      },
      true,
    );
  }

  /**
   * Trackpad swipe, and trackpad pinch.
   *
   * Registered natively and non-passively: a passive listener makes
   * preventDefault a no-op and the browser's horizontal back-navigation eats
   * the gesture before the book ever sees it.
   */
  #bindWheel(): void {
    const surface = this.#container;
    const onWheel = (event: WheelEvent) => {
      // A pinch arrives as a wheel event with `ctrlKey` set — there is no pinch
      // event on the desktop web. Left alone it zooms the whole browser window,
      // chrome and all, which is not what pinching a page means.
      if (event.ctrlKey) {
        event.preventDefault();
        this.#onZoomGesture?.(this.#zoom * Math.exp(-event.deltaY / 180), 0);
        return;
      }
      const span = this.#size.w * this.#scale * 0.55;
      if (this.#controller.wheel(event.deltaX, event.deltaY, span)) {
        event.preventDefault();
      }
    };
    surface.addEventListener("wheel", onWheel, { passive: false });

    // Double-click the paper to magnify it — the gesture people try before they
    // find the toolbar. Only on the page itself, so double-clicking the desk
    // around the book does nothing.
    const onDouble = (event: MouseEvent) => {
      // Tested against the paper's rect rather than the event target, because a
      // pan holds pointer capture and capture retargets the compatibility mouse
      // events to the capturing element — so `target.closest('.fb-page')` finds
      // nothing once magnified, and double-click would zoom in but never out.
      const paper = this.#sheet.getBoundingClientRect();
      const inside =
        event.clientX >= paper.left &&
        event.clientX <= paper.right &&
        event.clientY >= paper.top &&
        event.clientY <= paper.bottom;
      if (!inside) return;
      // The corners belong to the fold. A tap on one turns the page, so without
      // this a double-tap there turns *and* magnifies — two meanings fighting
      // over one gesture. Asking the controller rather than re-deriving the
      // radius here keeps a single answer to where a corner is. Only at fit:
      // magnified, a drag pans and the corners are not grabbable anyway.
      if (
        this.#zoom === 1 &&
        this.#controller.grabs(
          this.#toLocal(event.clientX, event.clientY),
          this.#bookWidth(),
        )
      ) {
        return;
      }
      event.preventDefault();
      this.#onZoomGesture?.(this.#zoom > 1 ? 1 : 1.6, 260);
    };
    surface.addEventListener("dblclick", onDouble);

    this.#detachWheel = () => {
      surface.removeEventListener("wheel", onWheel);
      surface.removeEventListener("dblclick", onDouble);
    };
  }

  // — rendering ————————————————————————————————————

  #pageElement(role: SlotRole, index: number): HTMLElement | null {
    const page = this.#manifest.pages[index];
    if (!page) return null;
    // Pool capacity has to cover every role a prebuild touches, or warming one
    // direction evicts the other.

    const key = `${role}:${index}`;
    let built = this.#pool.get(key);

    if (built) {
      // Refresh recency so the pages around the current spread never evict.
      this.#pool.delete(key);
    } else {
      built = buildPage(this.#manifest, page, this.#onNavigate);
      // A pooled page is detached, so its image would not decode until the
      // frame it is mounted — which for the flap and under-page is the first
      // frame of a fold. Forcing the decode here was meant to move that cost to
      // rest, and it does not: a detached element has no layout, so this decodes
      // at the image's natural size, and the paint needs the *painted* size.
      // Those are different cache entries and the browser keeps both apart.
      //
      // Measured, cover turn at 1440x900 on a 2x display: the screen image is
      // 1600x2265 and paints at 858x1214, a 1.86x downscale, and six
      // ImageDecodeTasks totalling 22-27ms still run inside the turn — one of
      // them 9.6ms, inside the single worst frame of the run. A vendor that
      // pre-renders pages to canvas records zero decodes across the same turn.
      //
      // Left in place because it still warms the HTTP cache and costs nothing.
      // Landing the decode at rest means painting the page at rest, which is a
      // change to how prefetch works rather than a stronger call here; serving a
      // variant near the painted size via srcset would cut the decode itself,
      // and the manifest currently offers only 200px, 1600px and 3000px.
      void built.image.decode?.().catch(() => {});
      if (this.#pool.size >= POOL_LIMIT) {
        const oldest = this.#pool.keys().next().value;
        if (oldest !== undefined) this.#pool.delete(oldest);
      }
    }

    this.#pool.set(key, built);
    return built.root;
  }

  /**
   * Which page index sits in each slot for the current leaf and turn.
   *
   * In spread mode a sheet carries two pages: turning sheet `k` folds page
   * `2k` away to show its verso `2k+1`, revealing `2k+2` beneath. Single-page
   * mode has no verso, so the incoming page fills both the flap and the cut.
   */
  #layout(): Record<SlotRole, number> {
    const k = this.#leaf;
    const forward = (this.#turn?.dir ?? 1) > 0;
    const { left, right } = spreadAt(k, this.spread);

    if (!this.spread) {
      return forward
        ? { left, right, under: k + 1, flap: k + 1 }
        : { left, right, under: k - 1, flap: k - 1 };
    }

    return forward
      ? { left, right, under: 2 * k + 2, flap: 2 * k + 1 }
      : { left, right, under: 2 * k - 3, flap: 2 * k - 2 };
  }

  /**
   * Split deliberately in two.
   *
   * `#syncStructure` touches the DOM tree, element widths and the book's scale
   * — all of which force layout — and runs only when something structural
   * actually changed. `#paintFold` runs on every animation frame and writes
   * nothing but transforms and clip paths, which the compositor can handle
   * without re-laying out the page.
   *
   * Doing structural work per frame is what makes a drag feel heavy: at 60fps
   * a single forced layout per frame is the whole budget.
   */
  #paint(): void {
    this.#syncStructure();
    this.#paintFold();

    // "At rest" is announced a frame later, deliberately.
    //
    // The controller emits `onTurn(null)` *before* `onCommit`, so at this point the
    // fold has finished but `#leaf` is still the old one and the slots still hold
    // the outgoing spread. Announcing rest here handed a consumer the pages it was
    // leaving: measured as `slots 0` on arrival at a page whose overlay was
    // plainly there, and a stray play on the page being left.
    //
    // A frame is also what makes a sprung-back turn work — nothing commits, the
    // spread is already final, and the same code path is correct.
    if (this.#turn === null && !this.#rested) this.#scheduleRest();
  }

  #syncStructure(): void {
    const turn = this.#turn;
    // `p` is deliberately absent: it changes every frame and changes nothing
    // structural.
    const key = [
      this.#leaf,
      this.spread ? 1 : 0,
      this.solo ? 1 : 0,
      turn ? turn.dir : 0,
      turn ? 1 : 0,
      this.mode,
      Math.round(this.#viewport.w),
      Math.round(this.#viewport.h),
    ].join("|");
    if (key === this.#structureKey) return;
    this.#structureKey = key;

    this.#rescale();

    const { left, right, under, flap } = this.#layout();
    const forward = (turn?.dir ?? 1) > 0;

    this.#fill("left", this.#slots.left, left);
    this.#fill("right", this.#slots.right, right);
    /*
     * Cleared at rest, and it has to stay that way. Recorded because the obvious
     * optimisation here is wrong twice over, and it was tried.
     *
     * A page's image is decoded when it is first painted, which for these two is the
     * first frame of a fold — so mounting them at rest looks like it should move that
     * decode into idle time. For the under-page it cannot. At rest it sits at z-index
     * 1 beneath the spread, Chromium does not raster tiles nothing can see, and so
     * mounting it primes nothing: measured on a dense document, a ~10.6ms decode a few
     * milliseconds before the sheet lands, present with the mounting and without it,
     * and unchanged by lifting the slot above the pages at 0.001 alpha or promoting it
     * with `will-change`. Mounting it somewhere a reader *can* see does work and is not
     * available — a solo leaf and a cover leave that half of the frame uncovered, and
     * the visual suite came back with page 3 rendered where the cover belongs, 30.6% of
     * the viewport different across four settled shots.
     *
     * Mounting only the flap avoids that, and costs more than it saves: the extra pool
     * churn evicts the pages either side, and a rebuilt page re-runs its fade-in (see
     * POOL_LIMIT), so the right-hand page was still fading when the fold began and the
     * under-page showed through it — 15.8% different at p=0.30.
     *
     * If it is hidden it is not rastered; if it is rastered it is not hidden. What is
     * left is to make the decode cheaper rather than earlier, which is what the
     * `compact` variant does: 2.4x less decode work at 1x, measured.
     */
    this.#fill("under", this.#slots.under, turn ? under : -1);
    this.#fillMirror(turn ? flap : -1);

    // The frame is always two pages wide in spread mode, so the right-hand
    // sheet always sits one page across. Solo leaves are handled by centring
    // the whole book, not by moving the page.
    const pageX = this.spread ? this.#size.w : 0;
    this.#slots.left.style.transform = "translateX(0px)";
    this.#slots.right.style.transform = `translateX(${pageX}px)`;
    this.#slots.under.style.transform = `translateX(${forward ? pageX : 0}px)`;
    // Which half the uncovered page occupies, so its gutter shading darkens toward
    // the spine rather than toward the outer edge. In a single-page layout there is
    // no spine to darken toward.
    this.#slots.under.dataset.side = this.spread ? (forward ? "right" : "left") : "none";
    this.#slots.flap.style.transform = `translateX(${forward ? pageX : 0}px) translateZ(0)`;
    // Opacity, never display: see the note on .fb-slot--flap. Destroying and
    // rebuilding this layer each turn cost a 117ms stall on the first frame.
    this.#slots.flap.classList.toggle(
      "is-folding",
      Boolean(turn) && this.mode === "fold",
    );

    if (!turn) {
      this.#slots.right.style.clipPath = "none";
      this.#slots.left.style.clipPath = "none";
    }

    this.#sizeEdges();
  }

  /** Per-frame. Transforms and clip paths only — never layout. */
  #paintFold(): void {
    // Cheap: one composited transform, no layout. It has to run per frame
    // because the offset is interpolated by the turn's own progress.
    this.#applyCentre();
    // Same reason: the stacks are a function of the turn's progress, not of the
    // committed leaf.
    this.#paintEdges();

    const turn = this.#turn;
    if (!turn) {
      // Leaving a non-fold transition: hand the pages back untransformed.
      if (this.mode !== "fold") this.#resetMotion();
      return;
    }

    if (this.mode !== "fold") {
      this.#paintMotion(turn);
      return;
    }

    const forward = turn.dir > 0;
    const origin = originFor(turn.dir, turn.cornerY, this.#size);
    const geometry = foldGeom(origin, { x: turn.px, y: turn.py }, this.#size);

    // The sheet being folded is clipped to what still lies flat; the flap is
    // the mirrored remainder.
    (forward ? this.#slots.right : this.#slots.left).style.clipPath =
      geometry.baseClip;
    (forward ? this.#slots.left : this.#slots.right).style.clipPath = "none";

    this.#flapMirror.style.clipPath = geometry.flapClip;
    this.#flapMirror.style.transform = geometry.matrix;
    this.#flapGloss.style.clipPath = geometry.flapClip;
    this.#flapGloss.style.transform = geometry.matrix;

    // Everything that exists only while the page is in flight has to be gone by
    // the time it lands.
    //
    // At p→1 the flap lies exactly over the page it has landed on, and it was
    // still tinting it — the gloss runs to 86% white at one end — and still
    // casting a 4px shadow. Both vanished at the commit, which measured as a
    // uniform ~4 grey-level shift across the whole page plus a spike at each
    // edge: the step that made a page stop rather than land. So they fade out
    // over the last stretch, reaching zero exactly where the controller commits.
    const settle = clamp((1 - turn.p) / GLOSS_FADE, 0, 1);
    this.#flapGloss.style.opacity = settle.toFixed(3);

    // Re-parsing a gradient string is expensive and the crease barely rotates
    // between frames, so only rewrite it when the angle visibly moves.
    const angle = Math.round(geometry.angle / 3) * 3;
    if (angle !== this.#glossAngle) {
      this.#glossAngle = angle;
      this.#flapGloss.style.background = `linear-gradient(${angle}deg, rgb(255 254 250 / 86%) 0%, rgb(243 240 233 / 50%) 22%, rgb(206 199 186 / 26%) 58%, rgb(140 132 118 / 16%) 100%)`;
    }

    // Quantised for the same reason — a sub-pixel shadow change is invisible
    // but still costs a full filter re-render.
    const lift = Math.round((Math.sin(Math.PI * turn.p) * 16 + 4) * settle);
    if (lift !== this.#flapLift) {
      this.#flapLift = lift;
      this.#slots.flap.style.filter = `drop-shadow(${forward ? -lift : lift}px ${Math.round(lift * 0.7)}px ${Math.round(lift * 0.8 + 4)}px rgb(38 32 22 / 30%))`;
    }
  }

  /**
   * The non-fold effects.
   *
   * Each is the outgoing page and the incoming page moving against each other,
   * parameterised by the same progress the fold uses — so a drag, a flick, an
   * arrow key and a trackpad swipe all drive them identically, with no second
   * gesture layer to keep in sync.
   */
  #paintMotion(turn: TurnState): void {
    const { w } = this.#size;
    const dir = turn.dir;
    const p = turn.p;
    const out = this.#slots.right;
    const incoming = this.#slots.under;

    switch (this.mode) {
      case "slide":
        out.style.transform = `translateX(${(-p * w * dir).toFixed(1)}px)`;
        out.style.opacity = "1";
        incoming.style.transform = `translateX(${((1 - p) * w * dir).toFixed(1)}px)`;
        incoming.style.opacity = "1";
        break;

      case "cards": {
        // The outgoing card is thrown off; the one beneath rises to meet you.
        const lift = 1 - p;
        out.style.transform = `translateX(${(-p * w * 1.15 * dir).toFixed(1)}px) rotate(${(-p * 9 * dir).toFixed(2)}deg)`;
        out.style.opacity = `${Math.max(0, 1 - p * 1.4).toFixed(3)}`;
        incoming.style.transform = `scale(${(0.9 + 0.1 * p).toFixed(3)}) translateY(${(lift * 12).toFixed(1)}px)`;
        incoming.style.opacity = "1";
        break;
      }

      case "coverflow": {
        // Rotation around the near edge, so pages swing like sleeves in a rack
        // rather than sliding flat.
        out.style.transform = `translateX(${(-p * w * 0.62 * dir).toFixed(1)}px) rotateY(${(-p * 48 * dir).toFixed(1)}deg) scale(${(1 - 0.16 * p).toFixed(3)})`;
        out.style.opacity = `${Math.max(0, 1 - p * 0.85).toFixed(3)}`;
        incoming.style.transform = `translateX(${((1 - p) * w * 0.62 * dir).toFixed(1)}px) rotateY(${((1 - p) * 48 * dir).toFixed(1)}deg) scale(${(0.84 + 0.16 * p).toFixed(3)})`;
        incoming.style.opacity = `${Math.min(1, 0.2 + p * 1.2).toFixed(3)}`;
        break;
      }

      case "onepage":
      default:
        out.style.transform = "none";
        out.style.opacity = `${(1 - p).toFixed(3)}`;
        incoming.style.transform = "none";
        incoming.style.opacity = `${p.toFixed(3)}`;
        break;
    }
  }

  #resetMotion(): void {
    for (const slot of [this.#slots.right, this.#slots.under, this.#slots.left]) {
      slot.style.transform = "";
      slot.style.opacity = "";
    }
  }

  /** The visible page stack migrates from one side to the other as you read. */
  /**
   * Warm the neighbouring spreads.
   *
   * Pages are only built when they reach a slot, so without this every turn
   * cold-fetches both incoming pages and the reader watches a blank spread for
   * as long as the network takes. Decoding ahead of time keeps the turn itself
   * off the critical path.
   */
  /**
   * Warm the next turn's pages, once the current one has been seen.
   *
   * Idle rather than immediate. The work is not urgent — it is for a gesture that has
   * not happened yet — and the frame it used to run on was the least affordable one in
   * the whole interaction. A timeout keeps it from being postponed for ever on a busy
   * page, and a turn already in flight pushes it back again rather than building DOM
   * underneath a moving fold.
   */
  #scheduleWarm(): void {
    this.#cancelWarm();
    const run = () => {
      this.#warmIdle = 0;
      this.#warmTimer = 0;
      if (this.#turn !== null) {
        this.#scheduleWarm();
        return;
      }
      this.#prefetch();
      // Mount them too, not just build them. `#paint` is what puts a built page into
      // its slot, and the commit ran it before these existed — so without this they
      // were mounted by the *next* turn's first paint, and their first layout and
      // raster landed inside the fold instead of before it.
      this.#paint();
    };
    const idle = (globalThis as { requestIdleCallback?: typeof requestIdleCallback })
      .requestIdleCallback;
    if (idle) this.#warmIdle = idle(run, { timeout: 400 });
    else this.#warmTimer = setTimeout(run, 60) as unknown as number;
  }

  #cancelWarm(): void {
    const cancel = (globalThis as { cancelIdleCallback?: typeof cancelIdleCallback })
      .cancelIdleCallback;
    if (this.#warmIdle && cancel) cancel(this.#warmIdle);
    if (this.#warmTimer) clearTimeout(this.#warmTimer);
    this.#warmIdle = 0;
    this.#warmTimer = 0;
  }

  #prefetch(): void {
    const span = this.spread ? 2 : 1;
    const current = this.currentPage;

    for (const offset of [span, span + 1, -span, -1]) {
      const page = this.#manifest.pages[current + offset];
      if (!page || this.#warmed.has(page.index)) continue;
      this.#warmed.add(page.index);

      const image = new Image();
      image.decoding = "async";
      // The same srcset the slot will carry, so this warms the source the slot will
      // actually ask for. Fetching `screen` unconditionally would, on every 1x
      // display, download the Retina image and then have the slot fetch the compact
      // one anyway — a prefetch that costs bandwidth and warms nothing.
      if (page.images.compact) {
        image.srcset = `${page.images.compact} 1x, ${page.images.screen} 2x`;
      }
      image.src = page.images.screen;
      // Held only until decode resolves; the HTTP cache is what the slot actually
      // benefits from. It cannot prime the decode: a detached element has no layout,
      // so this decodes at the image's natural size while the paint needs the painted
      // size, and Chromium keys its decode cache on the target size. Landing the
      // decode itself early is not available — see the note in #syncStructure.
      void image.decode?.().catch(() => {});
    }

    this.#prebuild();
  }

  /**
   * Build the pages a turn will need, before it starts.
   *
   * Without this, the under-page and the flap are constructed — DOM, link
   * hotspots, text layer — inside the first frame of the fold, which is the one
   * frame that must not be slow. Building them at rest costs nothing visible.
   */
  #prebuild(): void {
    if (!this.spread) {
      this.#pageElement("under", this.#leaf + 1);
      this.#pageElement("flap", this.#leaf + 1);
      return;
    }

    const k = this.#leaf;
    // Forward and backward both, since either could be the next gesture.
    this.#pageElement("flap", 2 * k + 1);
    this.#pageElement("under", 2 * k + 2);
    this.#pageElement("flap", 2 * k - 2);
    this.#pageElement("under", 2 * k - 3);
  }

  /**
   * How thick the paper stacks can get, in design units.
   *
   * Scaled to the book's own length, so the stack says something true: a
   * four-page leaflet has almost no bulk and a 200-page catalogue is a brick.
   * A fixed range made every document look the same thickness, which is a
   * decoration rather than a reading cue.
   *
   * Sheets, not pages — a stack is made of leaves, and each leaf is two pages.
   */
  /**
   * Announce rest on the next frame, once at most.
   *
   * Coalesced: `#paint` runs several times around a landing — the pre-commit
   * emit, the commit itself — and every one of them would otherwise queue another.
   */
  #scheduleRest(): void {
    if (this.#restRaf) return;
    this.#restRaf = requestAnimationFrame(() => {
      this.#restRaf = 0;
      // Motion may have resumed in the meantime; a queued announcement must not
      // start a video on a page that is moving again.
      if (this.#turn !== null || this.#rested) return;
      this.#rested = true;
      // Cleared here too, or the rising edge never fires again: `#moving` stayed
      // true after the first turn, so `#reportMotion(true)` returned early on
      // every turn after it and nothing paused or resumed again.
      this.#moving = false;
      this.#onMotion?.(false);
    });
  }

  /** Tell the owner only when the answer changes. */
  #reportMotion(moving: boolean): void {
    if (moving === this.#moving) return;
    this.#moving = moving;
    // Only the rising edge is announced here. Coming to rest is announced from
    // `#paint`, because it means "and the pages you can see are mounted".
    if (moving) {
      cancelAnimationFrame(this.#restRaf);
      this.#restRaf = 0;
      this.#rested = false;
      this.#onMotion?.(true);
    }
  }

  /** Is there a real page at this index? */
  #hasPage(index: number): boolean {
    return index >= 0 && index < this.#manifest.pageCount;
  }

  #edgeSpan(): { min: number; max: number } {
    // Design units, so this is divided by roughly 2.5 on screen. The old 3–23
    // range came out at 1–9 real pixels, which is too fine to read as a quantity
    // — and reading it is the entire point.
    return { min: 4, max: clamp(10 + this.leafCount * 1.8, 12, 58) };
  }

  /**
   * The stacks' fixed size. Only on a structural change: writing a width forces
   * layout, and `#paintEdges` now runs on every frame of a turn.
   */
  #sizeEdges(): void {
    const { max } = this.#edgeSpan();
    this.#edges.left.style.width = `${max.toFixed(1)}px`;
    this.#edges.right.style.width = `${max.toFixed(1)}px`;
  }

  /**
   * How many pages are left on either side.
   *
   * Revealed by `clip-path` out of a fixed-width strip rather than by setting a
   * width. Two reasons. A width write forces layout, and this runs every frame;
   * and a clip keeps the gradient's true 1px line pitch, where scaling the strip
   * would smear the lines into a blur.
   *
   * Running per frame is the point. Painting only at the commit meant the stacks
   * jumped the instant the page landed — measured as a 7px band of change at the
   * book's left edge, larger than the last twelve frames of the turn combined.
   * That discontinuity was the reason a page stopped instead of landing.
   */
  #paintEdges(): void {
    const { min, max } = this.#edgeSpan();
    // The turn in flight counts: half way through a forward turn, half a sheet
    // has moved from the right stack to the left one. The turn's own progress is
    // enough now that it runs to 1 — it used to be rescaled to reach 1 at the
    // early stop, so the stacks would not jump the pixel the truncation left over.
    const p0 = this.#turn ? this.#turn.p : 0;
    const turned = this.#leaf + (this.#turn ? p0 * this.#turn.dir : 0);
    const p = this.leafCount > 0 ? clamp(turned / this.leafCount, 0, 1) : 0;

    const left = min + (max - min) * p;
    const right = min + (max - min) * (1 - p);
    // Each stack is anchored against the page and grows away from it, so the
    // clip eats into the outer edge.
    // Quantised and guarded, like the gloss angle and the flap's lift above.
    //
    // One turn moves the stacks by span/leafCount — about 3 design px on a
    // 16-sheet book, or 0.1px per frame. Writing a new clip every frame for that
    // re-renders the strip's drop-shadow filter each time and cannot be seen, so
    // it is written only when the revealed edge actually moves a quarter of a
    // pixel. The final value still lands at the commit, which is what keeps the
    // landing continuous.
    const q = (shown: number) => (100 * (1 - Math.round(shown * 4) / 4 / max)).toFixed(2);
    const l = q(left);
    const r = q(right);
    if (l !== this.#edgeClip.l) {
      this.#edgeClip.l = l;
      this.#edges.left.style.clipPath = `inset(0 0 0 ${l}%)`;
    }
    if (r !== this.#edgeClip.r) {
      this.#edgeClip.r = r;
      this.#edges.right.style.clipPath = `inset(0 ${r}% 0 0)`;
    }
  }

  #fill(role: SlotRole, slot: HTMLElement, index: number): void {
    const element = index >= 0 ? this.#pageElement(role, index) : null;
    if (!element) {
      slot.replaceChildren();
      slot.style.visibility = "hidden";
      return;
    }
    slot.style.visibility = "";
    if (slot.firstChild !== element) slot.replaceChildren(element);
  }

  /**
   * The flap shows the reverse face of the sheet, so its content is mirrored
   * before the fold reflection is applied — otherwise the page reads backwards.
   */
  #fillMirror(index: number): void {
    const element = index >= 0 ? this.#pageElement("flap", index) : null;
    if (!element) {
      this.#flapFace.replaceChildren();
      return;
    }
    // The wrapper is built once in `#build`. Recreating it per call would
    // re-parent an entire page subtree — images, links, text — which forces a
    // fresh layout and can restart image decoding mid-turn.
    if (this.#flapFace.firstChild !== element) {
      this.#flapFace.replaceChildren(element);
    }
  }
}

function div(className: string): HTMLElement {
  const node = document.createElement("div");
  node.className = className;
  return node;
}

const clamp = (n: number, min: number, max: number) =>
  Math.min(Math.max(n, min), max);
