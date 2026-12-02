import {
  FoldController,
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
import { CurlRenderer, decodeForUpload, type CurlFaces } from "@flipbook/curl";
import type { Manifest } from "@flipbook/core";
import { buildPage, pauseOverlays, type PageElements } from "./pages.js";
import { PerfMonitor } from "./perf.js";
import { CurlWarmth } from "./warmth.js";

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
   * The first page of the spread a turn is heading for, as soon as that is decided — at once for a
   * key, a button or a click, at the release for a hand — or the current page again when a hand
   * lets a page fall back. Ahead of `onChange`, which waits for the commit. See the controller's
   * `onHeading`.
   */
  onHeading?: (page: number) => void;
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
 * Decoded pages held for a later upload — see `Book#holdReady`. Four covers the onward pages of a
 * turn in both directions; each is about 13MB outside the JS heap.
 */
const READY_LIMIT = 4;
/**
 * The paper colour the stylesheet is using, for a face whose texture has not arrived.
 *
 * Read from the cascade rather than hard-coded, so a themed book's flat-paper fallback is
 * its own paper and not the default one. Falls back to the stylesheet's own value if the
 * variable is missing or unparseable, which is what happens in a test DOM.
 */
function readPaper(element: HTMLElement): [number, number, number] | undefined {
  const raw = getComputedStyle(element).getPropertyValue("--fb-paper").trim();
  const match = /^#?([0-9a-f]{6})$|rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(raw);
  if (!match) return undefined;
  if (match[1]) {
    const n = Number.parseInt(match[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  return [Number(match[2]), Number(match[3]), Number(match[4])];
}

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
  /** True for the length of a zoom tween; see the note in #rescale. */
  #zooming = false;
  /** Live pan gesture while magnified: where it began, and the scroll then. */
  #pan: { x: number; y: number; left: number; top: number } | null = null;
  /**
   * The one pointer allowed to drive the book, and what it is driving.
   *
   * There was no such record. `#pan` said a pan was live and pointer *capture* was asked
   * whether a drag was — and a capture is held per pointer id, not per gesture, so with two
   * fingers down on the same surface it was true for both of them. Every question this file
   * asks about a live gesture now has one answer, and that answer names the pointer that owns
   * it.
   */
  #gesture: { id: number; kind: "drag" | "pan" } | null = null;
  /**
   * Where a mouse let go of a drag, so the corner can be lifted again once the sheet lands.
   *
   * Client coordinates rather than design units: the book may move underneath them — a commit
   * re-centres a solo leaf — and the point that matters is where the cursor is, not where the
   * page was when it was released. See `#rearmPeel`.
   */
  #rearm: { x: number; y: number } | null = null;
  #rearmTimer = 0;
  #sheet!: HTMLElement;
  #inner!: HTMLElement;
  #slots!: Record<"under" | "left" | "right" | "flap", HTMLElement>;
  /**
   * The curl canvas, and the renderer that owns it.
   *
   * Null when there is no WebGL2, when the context is refused, or when a shader will not
   * compile — and null for the rest of the session once a context is lost. Everything
   * that reads it also keeps the `clip-path` path alive beside it, which is why
   * `geometry.ts` is still exported and still tested.
   */
  #gl!: HTMLCanvasElement;
  #curl: CurlRenderer | null = null;
  /** Structural signature of the last frame handed to the renderer. */
  #glKey = "";
  /** The faces last handed to the renderer, so a mid-turn warm can ask for exactly those. */
  #glFaces: CurlFaces = {
    baseLeft: -1,
    baseRight: -1,
    leafFront: -1,
    leafBack: -1,
    gutter: false,
    spread: false,
    hard: false,
  };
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
  /** Last clip written to each paper stack, so an unchanged frame writes nothing. */
  #edgeClip: { l: string; r: string } = { l: "", r: "" };
  /** Cached container rect — reading it forces layout. */
  #rect: DOMRect | null = null;
  #resizeObserver: ResizeObserver | null = null;
  /** The layout pass, kept so a setting that changes the layout can ask for one. */
  #remeasure: (() => void) | null = null;
  /** Pending warm-up, so it can be cancelled on destroy or pushed back by a turn. */
  #warmIdle = 0;
  #warmTimer = 0;
  /**
   * Idle passes left in which to get every wanted page onto the GPU.
   *
   * The warm skips a page whose image has not decoded yet, and at load that is most of them —
   * so a single pass uploads nothing and the first turn draws flat paper. Bounded rather than
   * unconditional: a page whose image never arrives must not spin an idle callback for the life
   * of the session. Twelve passes at a 400ms idle timeout is about five seconds of trying, and
   * the commit path re-arms it afterwards anyway.
   */
  #warmTries = 0;
  /** Pages with an off-thread decode in flight, so a retry does not start a second one. */
  #decoding = new Set<number>();
  /** See `#holdReady`. */
  #ready = new Map<number, { bitmap: ImageBitmap; from: string }>();
  /**
   * Decoded LQIP placeholders, one per page, kept so a page is never re-decoded.
   *
   * Tiny by construction — the manifest's blur is a 20x28 WebP of a few hundred bytes — so
   * this holds kilobytes for a book of any length, against the megabytes a page texture costs.
   */
  #lqip = new Map<number, HTMLImageElement>();
  #detachWheel: (() => void) | null = null;
  #detachScroll: (() => void) | null = null;
  /**
   * The pointer listeners on `#container`, so `destroy()` can take them off again.
   *
   * The wheel and scroll listeners have always been detachable and these four were not,
   * which is the kind of asymmetry that reads as deliberate and was not. The container
   * belongs to the owner, not to the book — `Flipbook` empties it and hands it back — so a
   * pointermove over a destroyed book still ran `#toLocal` and `controller.hover()` against
   * a torn-down controller.
   */
  #detachPointer: (() => void) | null = null;
  #perf: PerfMonitor;
  /**
   * Keeps the curl warm while the reader is here — see `CurlWarmth` and `CurlRenderer.warm`. Without
   * it, every turn after a few seconds on a spread stuttered 33–100ms around its third frame.
   */
  #warmth = new CurlWarmth({
    warm: () => this.#warmCurl(),
    canWarm: () =>
      this.mode === "fold" &&
      this.#turn === null &&
      !this.#zooming &&
      (typeof document === "undefined" || document.visibilityState === "visible") &&
      this.#curlAlive() !== null,
  });
  #detachWarmth: (() => void) | null = null;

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
      /*
       * Which leaf a fold in geometry direction `dir` moves.
       *
       * The controller's reachability test is the one place that has to know this, and it
       * cannot work it out: `dir` describes which edge the sheet is bound along, and only
       * the book knows whether that edge is the next page or the previous one. Without it
       * an RTL book refuses the very first turn — a forward read is a `dir < 0` fold, and
       * the LTR expression looks at `currentLeaf - 1`, which is -1 on the cover.
       */
      leafAt: (dir) => (this.#readingDir(dir) > 0 ? this.#leaf : this.#leaf - 1),
      minLeaf: () => this.minLeaf,
      /*
       * 1000, the reference product's own turn — and the 640 it replaces was the same turn, misread.
       *
       * The controller spends exactly `flipMs` on a turn, so this number is the turn. It was 640,
       * matched to a screencast that measured theirs at 623ms. Recorded instead inside their page,
       * frame by frame through their own animation helper, the turn runs 1000ms — their flipbook
       * viewer sets `duration: 1e3` for every book — and 99% of its travel is done by about 650ms.
       * The rest is the drift (see `drift` in the controller), under a pixel a frame, which is
       * exactly what a capture cannot see. So 623 was where their turn stops *visibly* moving, and
       * a 640ms turn ended where theirs starts to float.
       *
       * This also lengthens the ceiling on a slow drag release's settle, which is clamped to
       * `flipMs`: from 640ms to 1000ms. The reference runs every release for its full duration, so
       * that moves the same direction.
       *
       * An owner who sets `flipMs` still gets what they asked for, and gets it literally.
       */
      flipMs: () => options.flipMs ?? 1000,
      /*
       * Asked per turn, not cached: someone can change the setting while a book is open, and
       * a reader who turns it on mid-document should not have to reload to be listened to.
       *
       * `flipMs` is left alone deliberately. The default turn is unchanged for everyone who
       * has not asked for less motion, and the controller collapses its own durations — the
       * released drag, the spring-back, the wheel settle, the corner peel — which are either
       * clamped against `flipMs` or, in the peel's case, not derived from it at all.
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
        // A sheet coming to rest is the moment a corner is free to be offered again.
        if (!turn) this.#rearmPeel();
      },
      // The only affordance for the grab gesture, so the cursor has to follow it.
      onHeading: (dir) => {
        // `dir` is geometry; the leaf counts in reading order — as in `onCommit`.
        const leaf = dir === 0 ? this.#leaf : clamp(this.#leaf + this.#readingDir(dir), 0, this.leafCount);
        options.onHeading?.(firstVisiblePage(leaf, this.spread));
      },
      onPeel: (corner) => {
        this.#container.classList.toggle("has-peel", corner !== null);
      },
      onCommit: (dir) => {
        this.#perf.report();
        options.onTurnEnd?.(dir);
        // `dir` is geometry; the leaf counts in reading order. Identical under LTR.
        this.#leaf = clamp(this.#leaf + this.#readingDir(dir), 0, this.leafCount);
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
    this.#initCurl();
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

  /**
   * Right to left, as a fact about the binding rather than about the text.
   *
   * `theme.rtl` used to reach only the chrome — `dir="rtl"` on the root and the arrow keys
   * swapped — which mirrored the toolbar and left the book itself opening from the wrong
   * side. An Arabic catalogue read cover-last.
   */
  get rtl(): boolean {
    return this.#manifest.theme.rtl === true;
  }

  /**
   * Reading intent to fold geometry.
   *
   * `dir > 0` in `@flipbook/fold` means a sheet bound on its left edge, folding right to
   * left. That is "next page" in an LTR book and "previous page" in an RTL one, so the two
   * senses have to be named apart — they were the same variable until RTL, which is exactly
   * why RTL only ever worked above the fold.
   */
  #geomDir(reading: Direction): Direction {
    return (this.rtl ? -reading : reading) as Direction;
  }

  /** And back: which way the reader moved, given the way the sheet folded. */
  #readingDir(geom: Direction): Direction {
    return (this.rtl ? -geom : geom) as Direction;
  }

  /**
   * Does this book have boards on the outside?
   *
   * `book` is what the effect has always meant, and for a long time it meant nothing: it
   * mapped to `fold` in `EFFECT_MODE` and rendered identically to `magazine`, with the only
   * trace of the intent a `data-density="hard"` attribute in `pages.ts` that nothing read.
   * `hardCovers` is here as well so the two are separable — a magazine with a stiff cover is
   * a real thing to want, and so is a book effect on stock that should stay soft.
   */
  get hardCovers(): boolean {
    const theme = this.#manifest.theme;
    return theme.hardCovers ?? theme.effect === "book";
  }

  /**
   * Is the leaf this turn is moving one of the boards?
   *
   * Only the outermost two, which is what a hardback is: the front cover and the back. A
   * forward turn lifts the leaf the reader is on, a backward one lifts the leaf before it —
   * the same asymmetry `#layout` applies, and getting it wrong would make the *second* leaf
   * of every book hinge instead of the first.
   *
   * A one-leaf book is a single board and both ends are the same leaf, which this handles by
   * falling out of the two comparisons rather than by special-casing it.
   */
  #hardTurn(turn: TurnState | null): boolean {
    if (!turn || !this.hardCovers) return false;
    // The same mapping the controller's `leafAt` hook uses, and for the same reason: which
    // leaf a fold moves is a reading fact. Read raw, an RTL book never hinged its front
    // board — it computed leaf -1 — and hinged an interior sheet instead.
    const leaf = this.#readingDir(turn.dir) > 0 ? this.#leaf : this.#leaf - 1;
    return leaf === 0 || leaf === this.leafCount - 1;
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
    /*
     * The turn in flight is stopped first, for the reason set out on `goTo`.
     *
     * A relayout moves `#leaf` under a running tween exactly as a jump does, and the tween
     * goes on emitting frames over the new spread and then commits `#leaf + dir` onto it.
     * Switching disposition mid-turn therefore landed a page away from where the reader was
     * put, and the fold that finished was painted from the wrong pair of pages.
     */
    this.#controller.cancelTurn();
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
  /**
   * The readable slice of the document, as 0-based page indices, inclusive.
   *
   * Clamped against the real page count on every read rather than stored, because a theme
   * outlives the document it was written for: replacing a 62-page PDF with a 12-page one
   * leaves `endPage: 40` behind, and a window pointing past the end would empty the book.
   * Reading it live means a stale window degrades to "the whole document", which is the
   * right failure.
   *
   * An inverted or nonsensical window is ignored entirely for the same reason — an owner
   * who typed 20–5 gets their book, not a blank page.
   */
  get pageWindow(): { first: number; last: number } {
    const count = this.#manifest.pageCount;
    const whole = { first: 0, last: Math.max(0, count - 1) };
    const { startPage, endPage } = this.#manifest.theme;
    const first = Number.isFinite(startPage) ? clamp(startPage! - 1, 0, whole.last) : 0;
    const last = Number.isFinite(endPage) ? clamp(endPage! - 1, 0, whole.last) : whole.last;
    return first <= last ? { first, last } : whole;
  }

  /**
   * The leaf that brings a page into view, inside the published window.
   *
   * Every assignment to `#leaf` from a page number goes through here. There were three —
   * a jump, the opening page, and the page held across a disposition change — and a window
   * enforced at only some of them is a book the reader can be put outside and then cannot
   * turn out of, which is worse than no window at all.
   */
  #leafFor(pageIndex: number): number {
    const { first, last } = this.pageWindow;
    return clamp(
      leafForPage(clamp(pageIndex, first, last), this.#manifest.pageCount, this.spread),
      this.minLeaf,
      this.leafCount,
    );
  }

  /** The first leaf the reader may reach. 0 unless the book is windowed. */
  get minLeaf(): number {
    const { first } = this.pageWindow;
    return first === 0 ? 0 : leafForPage(first, this.#manifest.pageCount, this.spread);
  }

  get leafCount(): number {
    const all = maxLeaf(this.#manifest.pageCount, this.spread);
    const { last } = this.pageWindow;
    if (last >= this.#manifest.pageCount - 1) return all;
    /*
     * The window's last page has to be *reachable*, so the bound is the leaf that shows it
     * — not that leaf minus one. In a spread the last page shares a leaf with its neighbour,
     * so a window ending on a left-hand page still turns onto the sheet that carries it.
     */
    return Math.min(all, leafForPage(last, this.#manifest.pageCount, this.spread));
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
    const { left, right } = spreadAt(this.#leaf, true, this.rtl);
    // Through `#hasPage`, so a published window narrows the book the same way a cover does
    // rather than pairing a real page with one the reader was not given.
    return !(this.#hasPage(left) && this.#hasPage(right));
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

  /**
   * Is a sheet actually leaving, as opposed to a corner lifted under the cursor?
   *
   * `#turn` is non-null for both, because a peel is emitted as a turn at about 4% progress —
   * that is what makes one set of geometry and one painter serve both. But everything that
   * means "this half of the book is being vacated" has to tell them apart, and the file kept
   * relearning that one site at a time: `dataset.retract` grew its own `!peel`, then
   * `#rescale`'s `is-solo` did, and three more sites in `#syncGl` and the warm never did. So
   * the question is asked in one place.
   *
   * Deliberately *not* used for the canvas's faces. A peel still lifts a real leaf and the
   * renderer draws whatever `leafFront`/`leafBack` name; excluding the peel there sets both
   * to -1, and `draw()` then puts a full-page sheet of blank paper over the page being
   * hovered. The distinction is about what a turn *means*, not about what is on screen.
   */
  #turning(): boolean {
    return this.#turn !== null && !this.#turn.peel;
  }

  /** Where a lone page must sit so it is centred in a two-page frame. */
  #centreAt(leaf: number): number {
    if (!this.spread) return 0;
    /*
     * Turned off, a lone leaf stays on the half of the spread it belongs to — the cover on
     * the right, the back page on the left — and the other half shows the desk.
     *
     * Answering 0 here is the whole implementation, and that is the point of the offset being
     * a function rather than a stored position: the interpolation across a turn, the pointer
     * mapping in `#toLocal` and the scroll centring all read through this, so none of them
     * needs to know the setting exists.
     */
    if (this.#manifest.theme.centreSingle === false) return 0;
    const { left, right } = spreadAt(leaf, true, this.rtl);
    // Through `#hasPage` for the same reason `solo` is: a windowed opening spread centres
    // its one real leaf rather than pairing it with an excluded page.
    const hasLeft = this.#hasPage(left);
    const hasRight = this.#hasPage(right);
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
   *
   * A peel is excluded, and it is the same argument turned around. A lifted corner is not a
   * page leaving, so the book is not on its way anywhere and the offset it is interpolating
   * *towards* belongs to a leaf the reader has not asked for. On the cover, where the offset
   * is a whole half-page, `PEEL_PROGRESS` of 0.045 slid the entire book sideways by about 14
   * design px the moment the cursor came within the grab radius, and slid it back on
   * retract — the book flinching away from the pointer. `#toLocal` reads through here, so
   * the hit-test origin moved with it and the corner the reader was reaching for was no
   * longer quite where they were reaching.
   */
  #centreOffset(): number {
    const turn = this.#turn;
    const from = this.#centreAt(this.#leaf);
    if (!turn || turn.peel) return from;
    const to = this.#centreAt(this.#leaf + this.#readingDir(turn.dir));
    return from + (to - from) * turn.p;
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
    this.#zooming = true;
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
      // Cleared before the last `#rescale`, so the settled scale is the one the backing
      // store is sized for.
      this.#zooming = false;
      this.#rescale();
      this.#applyCentre();
      this.#centreScroll();
      // Stay promoted while magnified. Dropping the hint tells Chrome to discard
      // the texture and raster again, which is the other blank frame — and the
      // layer is wanted anyway, because panning is what happens next. At fit it
      // goes, so an idle book is not holding a layer it has no use for.
      if (to === 1) this.#frame.style.willChange = "";
      // The zoom raster arrives asynchronously, so re-warming here catches whichever
      // variant has landed and the next idle pass catches the rest. This is what stops a
      // magnified page being drawn from its fit-size texture.
      if (k >= 1) this.#scheduleWarm();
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
    this.#controller.go(this.#geomDir(1));
  }

  prev(): void {
    this.#controller.go(this.#geomDir(-1));
  }

  /**
   * Put the reader on a page, at once and without a fold.
   *
   * The contents panel, a thumbnail, a link, the counter's prompt and the URL hash all
   * arrive here, and every one of them can arrive while a sheet is in the air.
   */
  goTo(pageIndex: number): void {
    /*
     * Stop the tween before moving the leaf out from under it. Clearing `#turn` is not
     * stopping it: `#turn` is this class's copy of what the controller last emitted, and the
     * controller's own rAF loop knew nothing about the jump.
     *
     * So the tween went on painting the fold over the destination spread and then committed
     * against the *new* leaf, adding its direction to it. Reproduced by jumping to page 20
     * 160ms into a forward turn: `onChange` reported page 19 as it should, the fold finished
     * on the wrong pair of pages, and the commit landed the reader on 21. The hash handler
     * comes through here too, so `#page=` links had the same behaviour.
     *
     * `cancelTurn` emits null and does not fire `onCommit`, which is the whole point — a
     * turn nobody finished must not advance anything — and it leaves a live drag or a peel
     * alone, so a jump from a keyboard shortcut cannot yank the page out of a hand.
     */
    this.#controller.cancelTurn();
    // Into the window, not just into the document: a `#page=` link, a search hit or a
    // contents entry can all name a page the book was published without.
    this.#leaf = this.#leafFor(pageIndex);
    this.#turn = null;
    /*
     * A jump has to announce rest even though nothing was moving.
     *
     * `onMotion` is edge-triggered, and a jump produces no edge: `#rested` is already true
     * from the spread being left, so `#paint` below saw nothing to announce and the arriving
     * spread was never handed to the owner. The visible result was overlays that only ever
     * played on a spread reached by turning — jump to a page with a video and it sat there
     * on its poster frame. Re-arming the flag makes the landing look like any other, which
     * is what it is; the outgoing spread's media is stopped by `#fill` as its page is
     * detached.
     *
     * Only the falling edge. A jump is not motion — nothing bends — so `onMotion(true)` is
     * deliberately not fired, and the page-turn rustle hanging off it stays silent.
     */
    this.#rested = false;
    this.#paint();
    this.#prefetch();
    /*
     * And warm the destination, which nothing else was going to do.
     *
     * `#scheduleWarm` is reachable from a commit and from the mount — the note on the latter
     * records it being "only reachable from `onCommit`" until a freshly loaded book was found
     * drawing its first turn on flat paper. A jump is the third way to arrive at a spread and
     * it was missed in exactly the same way: `#prefetch` fetches the images, and nothing
     * uploaded them, so the canvas had no texture for either page of the destination and drew
     * neither. Measured on a throttled jump to page 52: `incomplete: true` with `resident`
     * still naming the spread that was left, for as long as the images took — the same blank
     * paper as the turn case, reached by the page rail or a `#page=` link instead.
     */
    this.#scheduleWarm();
    this.#onChange();
  }

  destroy(): void {
    this.#curl?.destroy();
    this.#curl = null;
    this.#cancelWarm();
    cancelAnimationFrame(this.#restRaf);
    cancelAnimationFrame(this.#zoomRaf);
    // A pending re-arm would reach a torn-down controller a task later, for a cursor that is
    // no longer over anything.
    clearTimeout(this.#rearmTimer);
    this.#controller.destroy();
    this.#resizeObserver?.disconnect();
    this.#detachWheel?.();
    this.#detachScroll?.();
    // The four pointer listeners on the container, which nothing used to take off — see
    // the note on `#detachPointer`.
    this.#detachPointer?.();
    this.#warmth.destroy();
    this.#detachWarmth?.();
    // The observer behind `?debug=perf` outlives the book otherwise: a PerformanceObserver
    // is held by the entry stream, not by whoever constructed it, so it kept the monitor,
    // the container and every retained SlowFrame alive for the life of the document. A
    // remounted book then had two of them reporting.
    this.#perf.destroy();
    this.#pool.clear();
    this.#lqip.clear();
    for (const index of [...this.#ready.keys()]) this.#dropReady(index);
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
    /*
     * No mirror, no gloss, no pre-mirrored face, no primed drop-shadow filter.
     *
     * All four existed to make the 2D fold's flap read as the back of a sheet: the reflection
     * mirrored the content, so the content was pre-mirrored to compensate, and a gradient was
     * painted over it to disguise what remained. The mesh has two real faces and picks between
     * them with `gl_FrontFacing`, sampling the verso at `1 - u`, which is the same correction
     * expressed once instead of twice.
     *
     * The flap *slot* stays. It holds the built page whose image the verso texture is uploaded
     * from — a source, not a picture.
     */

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

    /*
     * The curl canvas, above every slot and inert to the pointer.
     *
     * Inside `#inner` rather than beside it, so it inherits the centring translate a solo
     * leaf rides on — a canvas that had to be centred separately would be a second copy
     * of `#applyCentre`, drifting a frame behind it on every resize.
     *
     * Appended last: the stylesheet gives it z-index 4, and being last as well means the
     * paint order agrees with the stacking order rather than relying on it.
     */
    this.#gl = document.createElement("canvas");
    this.#gl.className = "fb-book__gl";
    // Hidden from assistive technology: it is pixels, and the accessible text lives outside the
    // canvas — see the accessibility note in the README.
    this.#gl.setAttribute("aria-hidden", "true");
    this.#inner.append(this.#gl);

    this.#frame = div("fb-book__frame");
    this.#frame.append(this.#sheet, this.#inner);
    this.#container.append(this.#frame);

    this.#bindPointer();
    this.#bindWheel();
    this.#bindWarmth();
  }

  /**
   * Build the renderer, or decide to do without one.
   *
   * Once, at construction, and never retried. Picking per turn would mean a book that
   * folds one way and curls the next, and the two are not identical mid-turn even though
   * they agree exactly at both ends.
   */
  #initCurl(): void {
    this.#curl = CurlRenderer.create({
      canvas: this.#gl,
      size: this.#size,
      pageShadow: this.#manifest.theme.pageShadow !== false,
      paper: readPaper(this.#container),
    });
  }

  /**
   * Has the curl gone away since we last looked?
   *
   * A lost context is not recovered — restoring means recompiling programs and
   * re-uploading every page, and the moment a context is lost is the moment the reader is
   * dragging. So the renderer is dropped, the DOM path takes over for the rest of the
   * session, and the turn in flight finishes as a flat fold rather than stopping halfway.
   */
  /**
   * What the curl renderer last drew, or null when the flat path is in charge.
   *
   * Exists for `scripts/visual.mjs`. That suite aims at a fold progress, reads back what it
   * actually achieved, corrects, and refuses to snapshot anything it could not land within
   * 0.01 — which is the reason its baselines are trustworthy rather than a record of
   * whatever geometry happened. It used to read the progress off the reflection matrix the
   * DOM renderer wrote into a style attribute. A mesh writes no matrix, so the renderer has
   * to say.
   *
   * Not written to the DOM per frame, deliberately: `#paintFold` runs sixty times a second
   * and touching an attribute there is the kind of thing that makes a drag feel heavy. The
   * harness asks when it wants to know.
   */
  curlState(): ReturnType<CurlRenderer["debugState"]> | null {
    // Null in any effect the curl does not draw. `#paintFold` hands slide, cards, coverflow
    // and onepage to `#paintMotion` and never reaches the renderer, so its last-drawn state
    // would be whatever the previous fold left there — a stale progress that a harness would
    // read as the current one and quietly snapshot the wrong geometry against.
    if (this.mode !== "fold") return null;
    return this.#curlAlive()?.debugState() ?? null;
  }

  #curlAlive(): CurlRenderer | null {
    if (this.#curl && this.#curl.lost) {
      this.#curl.destroy();
      this.#curl = null;
      this.#gl.style.display = "none";
      this.#inner.classList.remove("is-canvas");
      /*
       * And `is-turning`, which only `#syncGl` ever cleared — and `#syncGl` returns at its
       * first line once there is no renderer.
       *
       * A context is most likely to be lost while the GPU is busy, which is to say during a
       * turn, which is exactly when this class is set. So the one moment it could be
       * stranded was the one moment it was. It hides every video, iframe and audio control
       * on the spread, so the failure was a book that lost its overlays for the rest of the
       * session — the media still playing, still audible, and nowhere on screen. Cleared
       * here rather than left to the next `#syncGl` because there is no next one.
       */
      this.#inner.classList.remove("is-turning");
    }
    return this.#curl;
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

      // Read before the viewport moves, because both of these are derived from it.
      // `this.spread` is a function of `#viewport.w`, and `currentPage` is a function of
      // `spread` — so asking afterwards asks the new layout what the old one was showing.
      const wasSpread = this.spread;
      const heldPage = this.currentPage;

      this.#rect = null;
      const rect = this.#container.getBoundingClientRect();
      this.#viewport = { w: rect.width, h: rect.height };

      // The first measurement is the first moment `spread` is knowable, so it is
      // the earliest the requested page can be turned into a leaf.
      if (this.#startPage !== null) {
        this.#leaf = this.#leafFor(this.#startPage);
        this.#startPage = null;
      } else if (this.spread !== wasSpread) {
        /*
         * A resize that crosses `SPREAD_MIN_WIDTH` changes what a leaf *is*, so the number
         * has to be remapped or it means something else afterwards.
         *
         * `relayout()` has held the reader's page across this since disposition became a
         * setting, and the resize path — the far more common way to cross it — simply did
         * not use it. Only `#startPage` was ever resolved, and only on the first pass.
         *
         * Measured on a 40-page book at page 30, 700px → 1400px: leaf 30 stayed 30 while
         * `leafCount` fell to 20, so `currentPage` reported 59, `#layout()` resolved pages
         * 59 and 60, neither exists, both slots emptied — and `next()` and `prev()` both
         * refused, because the controller's reachability test is `0 <= index < leafCount`
         * and 30 fails it in both directions. A blank book that would not turn, from
         * nothing but widening a window. The other way, 1400px → 700px at page 19, kept
         * leaf 10 and quietly moved the reader to page 10.
         *
         * The page is what is held, not the leaf, and specifically `currentPage` — the
         * leftmost page on screen, which is what the counter names and what a deep link
         * carries. Going spread → single the reader keeps the left-hand page of the pair
         * they were reading and the right-hand one becomes the next turn; going single →
         * spread the page they were on is paired with its neighbour, on whichever side of
         * the gutter the pagination puts it. Either way the page they were looking at is
         * still on screen, which is the only property worth guaranteeing across a
         * disposition change.
         */
        this.#leaf = this.#leafFor(heldPage);
      }

      this.#rescale();
      this.#paint();
      this.#prefetch();
      /*
       * And warm the GPU textures, which the commit path alone was not enough to do.
       *
       * `#scheduleWarm` was only reachable from `onCommit`, so on a freshly loaded book nothing
       * had been uploaded when the reader made their first gesture — and a face with no texture
       * draws as flat paper by design. The intended degradation is one turn on a page that
       * arrived late; what actually happened was a completely blank spread on the first turn of
       * every session, every time. Scheduling it here as well costs an idle callback.
       */
      this.#scheduleWarm();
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

    /*
     * The canvas's backing store, in the layout pass and nowhere else.
     *
     * Resizing a canvas reallocates its buffers and drops a frame, so doing it per frame
     * would cost one every time the window moved by a pixel. The CSS box is the frame's
     * own design units — the frame's `scale()` does the rest — so the device pixel ratio
     * has to fold the book's scale in as well, or a magnified curl rasters at the
     * unmagnified size and comes out soft next to the DOM page it replaces.
     */
    const curl = this.#curlAlive();
    if (curl) {
      // The CSS box every frame — it is a style write the compositor absorbs.
      this.#gl.style.width = `${bookW}px`;
      this.#gl.style.height = `${this.#size.h}px`;
      /*
       * The backing store only when the scale has settled.
       *
       * `#rescale` runs on every frame of a zoom tween, and the ratio below moves with the
       * zoom — so resizing here unconditionally reallocates the canvas's buffers sixty times
       * a second for the length of the animation, which is the one thing the comment on
       * `resize` says never to do. The tween sets `#zooming` for its duration and clears it
       * on the last frame, and that last frame is what gets the new size. In between the
       * canvas is scaled by the frame's own transform, which is what the DOM pages are doing
       * too.
       */
      if (!this.#zooming) {
        curl.resize(bookW, this.#size.h, (globalThis.devicePixelRatio || 1) * this.#scale);
      }
    }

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
    //
    // A peel is not that moment. `!this.#turn` counted one, so hovering the corner of a
    // notebook's cover pulled the stitched spine across the empty half of the frame and
    // dropped it again on retract — the same family as the sideways slide `#centreOffset`
    // records, and the same answer: a lifted corner must leave the book at rest looking
    // exactly as it did.
    this.#frame.classList.toggle("is-solo", this.solo && !this.#turning());
    this.#frame.dataset.mode = this.mode;
    /*
     * Magnified, which the stylesheet needs in order to put the vector render in front of the
     * canvas — see `.fb-page__zoom`.
     *
     * Written here, off `#zoom`, rather than reusing the root's `.is-zoomed`: this one is exact at
     * every instant of a zoom tween, because it is set from the same interpolated value the frame's
     * scale is, and it lands on 1 at the moment the vector canvas is thrown away. `.is-zoomed` is
     * the *intent*, set before the tween begins, which is a whole animation early.
     */
    this.#inner.classList.toggle("is-magnified", this.#zoom > 1);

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

    // `#turning()`: a corner lifted under the cursor is not a page leaving. Without
    // it, merely hovering a left corner on the second spread stripped the paper
    // from under a page still lying flat. This was the first site to need the
    // distinction and for a long time the only one that had it; it now reads through
    // the same helper as the rest.
    const leaving = this.#turning() ? this.#turn : null;
    this.#frame.dataset.retract =
      leaving && this.spread && !this.#hasPage(layout.under)
        ? leaving.dir > 0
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

    const onDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      /*
       * One pointer owns the book, and it is the first one to arrive.
       *
       * Neither half of this guard was here, and the pair of them is what a second finger did
       * to a live drag. `pointerDown` reads a press that lands on a sheet already in flight as
       * a *resumed* turn — deliberately, so a page can be caught — so the second finger
       * rebuilt the session around its own offsets while the first finger's moves went on
       * driving that same session through the old ones. Two pointers writing alternate frames
       * of one fold is a fold that shakes rather than one that moves, and whichever finger
       * lifted first ended it for both.
       *
       * `isPrimary` is the platform's own answer to "is this the first pointer of the
       * sequence". The live-gesture test beside it covers the case where our bookkeeping and
       * the platform's disagree — a press arriving for a pointer we never saw finish.
       */
      if (!event.isPrimary) return;
      if (this.#gesture) return;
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
          this.#gesture = { id: event.pointerId, kind: "pan" };
          this.#container.classList.add("is-dragging");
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
      if (!started) return;
      this.#gesture = { id: event.pointerId, kind: "drag" };
      // The press is the answer to whatever peel invited it; there is nothing left to re-arm.
      this.#rearm = null;
      /*
       * The cursor for the length of the drag, and it takes a class of its own.
       *
       * `.fb-book.has-peel:active` was what said `grabbing`, and it could never match:
       * `pointerDown` cancels the peel that invited the press, `onPeel(null)` takes `has-peel`
       * off in the same tick, and the whole drag then ran under a default arrow — the one
       * gesture in the viewer that is unambiguously a grab, drawn as though nothing were being
       * held. A state the stylesheet has to see cannot be inferred from one the press destroys.
       */
      this.#container.classList.add("is-dragging");
      surface.setPointerCapture(event.pointerId);
    };

    const onMove = (event: PointerEvent) => {
      const gesture = this.#gesture;
      // Moves from any other pointer belong to nothing: not to this gesture, and not to a
      // hover either, because the hand that is holding the page is not also pointing at it.
      if (gesture && gesture.id !== event.pointerId) return;
      if (gesture?.kind === "pan") {
        const scroller = this.#container.parentElement;
        if (scroller && this.#pan) {
          scroller.scrollLeft = this.#pan.left - (event.clientX - this.#pan.x);
          scroller.scrollTop = this.#pan.top - (event.clientY - this.#pan.y);
        }
        return;
      }
      if (gesture) {
        this.#controller.pointerMove(
          this.#toLocal(event.clientX, event.clientY),
          this.#bookWidth(),
          event.clientX,
        );
        return;
      }
      /*
       * A peel is a cursor's affordance, so only a device with a cursor arms one.
       *
       * Ungated, a touch that merely crossed a corner on its way somewhere else lifted it —
       * and touch delivers no `pointerleave`, so nothing ever put it back down. The corner
       * stayed raised for the rest of the session, on a book whose reader has no pointer to
       * explain it with, and the stack it strips from under a lifted page went with it.
       */
      if (this.#zoom === 1 && event.pointerType === "mouse") {
        this.#controller.hover(
          this.#toLocal(event.clientX, event.clientY),
          this.#bookWidth(),
        );
      }
    };

    /**
     * Let go of the pointer, whatever it is the sequence did.
     *
     * `pointerup` and `pointercancel` share the capture release and the pan reset and
     * nothing else, which is what the shape here is about. They used to share everything:
     * both ran `pointerUp()`.
     *
     * A cancel is the system taking the pointer away — a touch turned into a browser
     * gesture, the window losing focus, a stylus leaving range — and the reader did not
     * finish anything. Treated as a release it committed a turn from wherever the drag
     * happened to be, and worse, `pointerUp` sets `#suppressClick` for the click that
     * follows a drag. No click follows a cancel. So the flag sat there and ate the reader's
     * next genuine click, which on a page of links is one dead link per interrupted touch.
     *
     * `cancelDrag()` is what the controller has always offered for this and nothing called
     * it: it springs the sheet back to flat over 240ms and commits nothing.
     */
    const endGesture = (event: PointerEvent, cancelled: boolean) => {
      const gesture = this.#gesture;
      /*
       * Only the pointer that owns the gesture may end it.
       *
       * A release from any other one — the second finger of a pinch lifting, a button let go
       * over a book it never pressed — used to run `pointerUp()` and commit whatever the
       * finger still on the page had reached, from under it.
       */
      if (!gesture || gesture.id !== event.pointerId) return;
      const dragging = gesture.kind === "drag";
      /*
       * The bookkeeping goes down before the capture does.
       *
       * Releasing a capture is what makes the platform fire `lostpointercapture`, and that
       * listener exists to cancel a drag nothing else ended — so it has to find this one
       * already finished, or the ordinary end of every drag would spring back instead of
       * committing.
       */
      this.#clearGesture();
      if (surface.hasPointerCapture(event.pointerId)) {
        surface.releasePointerCapture(event.pointerId);
      }
      if (!dragging) return;
      if (cancelled) {
        this.#controller.cancelDrag();
        return;
      }
      // Remembered before the settle starts, because the settle is what will announce that the
      // corner is free again — see `#rearmPeel`.
      if (event.pointerType === "mouse" && this.#zoom === 1) {
        this.#rearm = { x: event.clientX, y: event.clientY };
      }
      this.#controller.pointerUp();
    };

    const onUp = (event: PointerEvent) => endGesture(event, false);
    const onCancel = (event: PointerEvent) => endGesture(event, true);
    const onLeave = () => this.#controller.clearHover();

    /**
     * A gesture the platform is never going to finish.
     *
     * `pointerup` and `pointercancel` were the only two ways out of a drag, and neither is
     * guaranteed. Alt-tab away with the button down, or release it over another window, and
     * Chrome delivers no `pointerup` at all — so the drag stayed live for ever. That state is
     * what `go`, `wheel`, `hover`, `clearHover` and `cancelTurn` all decline on, so the book
     * went dead to the keyboard, the trackpad and every button in the toolbar until the reader
     * happened to press on the page again. One interrupted drag, and nothing worked.
     *
     * Three signals, because they cover different holes. `blur` is the window losing focus with
     * the button still down. `visibilitychange` is the tab or the whole window going away
     * without a blur — a space switch, a screen locking — which is also the case a
     * `requestAnimationFrame` tween cannot survive, so a drag left live there could not even be
     * finished by moving the pointer back. And `lostpointercapture` is the platform taking the
     * capture back on its own: the captured element removed, a system gesture claiming the
     * pointer. A drag with no capture can never receive another move, so it is over whether or
     * not anything said so.
     *
     * All three end in a spring-back rather than a commit, for the reason `pointercancel` does:
     * the reader did not let go of anything, so nothing they did means "turn the page".
     */
    const onBlur = () => this.#abandonGesture();
    const onHidden = () => {
      if (document.visibilityState === "hidden") this.#abandonGesture();
    };
    const onLostCapture = (event: PointerEvent) => {
      if (this.#gesture?.id === event.pointerId) this.#abandonGesture();
    };

    // Swallow the click that follows a drag, so dragging across a link does not
    // also follow it.
    const onClick = (event: MouseEvent) => {
      if (this.#controller.consumeClickSuppression()) {
        event.stopPropagation();
        event.preventDefault();
      }
    };

    surface.addEventListener("pointerdown", onDown);
    surface.addEventListener("pointermove", onMove);
    surface.addEventListener("pointerup", onUp);
    surface.addEventListener("pointercancel", onCancel);
    surface.addEventListener("pointerleave", onLeave);
    surface.addEventListener("lostpointercapture", onLostCapture);
    surface.addEventListener("click", onClick, true);
    // On the window and the document, not the surface: a book that has lost the pointer is
    // exactly a book that will not be told anything more through it.
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onHidden);

    this.#detachPointer = () => {
      surface.removeEventListener("pointerdown", onDown);
      surface.removeEventListener("pointermove", onMove);
      surface.removeEventListener("pointerup", onUp);
      surface.removeEventListener("pointercancel", onCancel);
      surface.removeEventListener("pointerleave", onLeave);
      surface.removeEventListener("lostpointercapture", onLostCapture);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onHidden);
      // `capture: true` has to be repeated here or the removal silently misses: the
      // capture flag is part of the listener's identity, not a property of the callback.
      surface.removeEventListener("click", onClick, true);
    };
  }

  /**
   * Forget the live gesture.
   *
   * The pointer's bookkeeping only — nothing here says anything to the controller about what
   * the fold should do next, because the three callers disagree about that and agree about
   * this.
   */
  #clearGesture(): void {
    this.#gesture = null;
    this.#pan = null;
    this.#container.classList.remove("is-dragging");
  }

  /**
   * Give up a gesture nothing is going to finish, and spring the sheet back.
   *
   * Safe to call when there is no gesture, which is most of the time: it is wired to a window
   * blur and a visibility change, and those fire for reasons that have nothing to do with the
   * book.
   */
  #abandonGesture(): void {
    const gesture = this.#gesture;
    if (!gesture) return;
    const dragging = gesture.kind === "drag";
    // Cleared first, so the `lostpointercapture` the release below fires finds nothing to do.
    this.#clearGesture();
    this.#rearm = null;
    if (this.#container.hasPointerCapture(gesture.id)) {
      this.#container.releasePointerCapture(gesture.id);
    }
    if (dragging) this.#controller.cancelDrag();
  }

  /**
   * Put the lifted corner back under the cursor once the sheet has settled.
   *
   * A press cancels the peel that invited it, and that is right — a corner cannot be both
   * offered and held. Nothing armed it again afterwards, though, so a drag released below the
   * commit threshold sprang back to a *flat* corner under a stationary cursor, with the grab
   * cursor gone and no affordance left to say the gesture is still there. The book looked like
   * it had withdrawn the page. Any movement of the mouse put it right, which is exactly the
   * kind of defect that survives every demo.
   *
   * Deferred by a task rather than run where it is called from: that is inside the controller's
   * own `onTurn` emit, and `hover()` emits again. Re-entering the controller mid-emit is how two
   * writers end up on one frame. By the next task the settle has finished and the commit has
   * moved `#leaf`, so `hover` is asked about the book the reader is actually looking at — which
   * matters at the end of the last page, where the corner that was just dragged no longer grabs.
   */
  #rearmPeel(): void {
    const at = this.#rearm;
    if (!at) return;
    this.#rearm = null;
    clearTimeout(this.#rearmTimer);
    this.#rearmTimer = setTimeout(() => {
      this.#rearmTimer = 0;
      // Whatever the pointer is doing now outranks where it was when it let go.
      if (this.#gesture || this.#zoom !== 1) return;
      // The landing may have re-centred the book under the cursor, and the cached rect is from
      // before it.
      this.#rect = null;
      this.#controller.hover(this.#toLocal(at.x, at.y), this.#bookWidth());
    }, 0) as unknown as number;
  }

  /**
   * Trackpad swipe, and trackpad pinch.
   *
   * Registered natively and non-passively: a passive listener makes
   * preventDefault a no-op and the browser's horizontal back-navigation eats
   * the gesture before the book ever sees it.
   */
  /**
   * What counts as the reader being here, for `CurlWarmth`: the hand on the pointer or the trackpad
   * over the book, or a key. Passive, and separate from the gesture listeners, so warming can never
   * change what a gesture does.
   */
  #bindWarmth(): void {
    const surface = this.#container;
    const onInput = () => this.#warmth.input();
    const passive = { passive: true } as const;
    surface.addEventListener("pointermove", onInput, passive);
    surface.addEventListener("pointerdown", onInput, passive);
    surface.addEventListener("wheel", onInput, passive);
    document.addEventListener("keydown", onInput, passive);
    this.#detachWarmth = () => {
      surface.removeEventListener("pointermove", onInput);
      surface.removeEventListener("pointerdown", onInput);
      surface.removeEventListener("wheel", onInput);
      document.removeEventListener("keydown", onInput);
    };
  }

  /** One warm-up, with the pages the next forward turn would lift and uncover. */
  #warmCurl(): void {
    const curl = this.#curlAlive();
    if (!curl) return;
    // At rest `#layout` answers for a forward turn.
    const layout = this.#layout();
    const page = (index: number) => (this.#hasPage(index) ? index : -1);
    curl.warm({
      baseLeft: this.spread ? page(layout.left) : -1,
      baseRight: page(layout.under),
      leafFront: page(layout.right),
      leafBack: page(layout.flap),
      gutter: this.#manifest.theme.centreGutter !== false,
      spread: this.spread,
      hard: false,
    });
  }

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
    /*
     * Reading direction, not geometry.
     *
     * The `under`/`flap` arithmetic below is in *page indices*, and page indices count in
     * reading order — so this has to be "is the reader going forwards", which is the opposite
     * of `dir` in an RTL book. Reading it raw made every forward turn in an RTL spread take
     * the backward branch: at leaf 1 it resolved `flap: 0, under: -1` where the turn needs
     * `flap: 3, under: 4`, so the sheet carried the wrong verso over an empty slot.
     *
     * Defaulted to forward at rest rather than through `#readingDir(1)`, which would invert
     * the resting default under RTL. Nothing reads `under`/`flap` at rest, but a resting
     * value that flips with a theme setting is a trap for whatever reads it next.
     */
    const forward = this.#turn ? this.#readingDir(this.#turn.dir) > 0 : true;
    const { left, right } = spreadAt(k, this.spread, this.rtl);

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
      /*
       * A peel and a turn, not just "something folded". Every mouse drag begins as a hovered
       * corner and the controller hands the peel straight to the drag, in the same direction — so
       * with `turn ? 1 : 0` here the key did not change, and the drag ran on the peel's at-rest
       * answers: still solo, no retract, the sheet a full spread. On the last spread that left the
       * book's paper and shadow outlining a page the reader had already dragged away.
       */
      turn ? (turn.peel ? "peel" : "turn") : "rest",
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
    this.#slots.flap.style.transform = `translateX(${forward ? pageX : 0}px)`;
    this.#sizeEdges();
    this.#syncGl(turn, { left, right, under, flap }, forward);
  }

  /**
   * Which page is on which surface.
   *
   * `#layout` resolves four page indices; the renderer wants the same four under different
   * names. A turning sheet carries its recto on the face the reader can see and its verso on
   * the other, and `flap` is that verso — which is why the flap's page index is `2k+1` and not
   * `2k`. So the mapping is a rename, not a second layout.
   *
   * There is nothing to hide any more. The canvas draws every page, every frame, and the page
   * elements exist only to hold the decoded images the textures are uploaded from — so the
   * whole apparatus of dimming a DOM layer at the right moment, and the two classes and two
   * keys that had to agree about when, is gone with it.
   */
  #syncGl(
    turn: TurnState | null,
    layout: Record<SlotRole, number>,
    forward: boolean,
  ): void {
    const curl = this.#curlAlive();
    if (!curl) return;

    /*
     * Two questions, and conflating them is what put three separate behaviours on a hover.
     *
     * `folding` is "is there a leaf on the canvas" — true for a peel, because a peel lifts a
     * real sheet and the mesh has to be told which pages are on its two faces. Dropping the
     * peel from *this* one is not an option: `draw()` renders a leaf whenever the controller
     * hands it a turn, so `leafFront: -1` would put a full page of blank paper over the page
     * the reader is hovering.
     *
     * `turning` is "is a page leaving", which is a peel's whole opposite. Everything below
     * that stands the book down for the duration of a movement belongs to this one, and all
     * of it used to read `folding`.
     */
    const folding = turn !== null && this.mode === "fold";
    const turning = turn !== null && !turn.peel && this.mode === "fold";
    const hard = folding && this.#hardTurn(turn);
    /*
     * Only real pages are faces; anything else is -1, which the renderer reads as "no page here"
     * and answers with the desk. The layout's arithmetic runs off both ends of the book: before
     * the cover it happens to land on -1, but past the back page it lands on `pageCount`, which the
     * renderer took for a page it simply had no texture for — so the half the last leaf leaves was
     * drawn as nothing at all, not even the desk with the leaf's shadow on it.
     */
    const page = (index: number) => (this.#hasPage(index) ? index : -1);
    layout = {
      left: page(layout.left),
      right: page(layout.right),
      under: page(layout.under),
      flap: page(layout.flap),
    };

    const faces: CurlFaces = !this.spread
      ? {
          baseLeft: -1,
          baseRight: folding ? layout.under : layout.right,
          leafFront: folding ? layout.right : -1,
          leafBack: folding ? layout.flap : -1,
          gutter: false,
          spread: false,
          hard,
        }
      : folding
        ? {
            // The half being uncovered holds the revealed page; the other keeps its own.
            baseLeft: forward ? layout.left : layout.under,
            baseRight: forward ? layout.under : layout.right,
            leafFront: forward ? layout.right : layout.left,
            leafBack: layout.flap,
            gutter: this.#manifest.theme.centreGutter !== false,
            spread: true,
            hard,
          }
        : {
            baseLeft: layout.left,
            baseRight: layout.right,
            leafFront: -1,
            leafBack: -1,
            /*
             * The valley exists only if there is a page on the other side of it. `solo` is
             * `!(hasLeft && hasRight)` against the real page count, which is the question, and it is
             * the same fact `is-solo` hands the stylesheet — so the two renderers cannot disagree
             * about where the gutter goes, which is the property `light.ts` exists to protect.
             */
            /*
             * And the theme can refuse one outright. `.fb-page::after` and the shader's
             * gutter term are kept in lockstep on purpose — see `light.ts` — so the switch
             * has to reach both, and this is the canvas half of it.
             */
            gutter: !this.solo && this.#manifest.theme.centreGutter !== false,
            spread: true,
            // Nothing is turning, so nothing is hinging.
            hard: false,
          };

    curl.setFaces(faces);
    this.#glFaces = faces;

    /*
     * The speculative warm is frozen for the duration of a turn; the turn's own faces are not.
     *
     * Freezing everything is what guaranteed the blank spread. The only upload path is the idle
     * warm, and it declines to run while a turn is live — so a turn beginning before the warm had
     * reached the destination spread could not upload those pages *at any point during it*, and drew
     * them as `--fb-paper` from first frame to last, recovering only on the next idle pass. The
     * fallback was designed for a page that arrived late, and was silently covering for a page that
     * could not arrive at all.
     *
     * So the four faces this turn is about are exempt, and attempted immediately rather than at the
     * next idle callback. Uploading one mid-turn may cost a frame; drawing paper costs the turn.
     *
     * A peel freezes too, and with **no exemptions** — which is the opposite trade from a turn, on
     * purpose.
     *
     * A turn exempts its four faces because paper for 900ms costs the whole turn, and one late
     * frame is the cheaper of the two. A peel inverts both halves of that. It is the first thing a
     * reader's cursor does, so a hitch there is a first-touch impression; and it lifts a corner far
     * enough to show a sliver, so a face that is genuinely not resident costs a frame of paper in
     * a corner rather than a spread of it. Cheap to lose, expensive to stall for.
     *
     * This was briefly `turning`, which thawed on a peel. That was aimed at a real bug and hit the
     * wrong half of it: a resting peel held the freeze indefinitely, and *together with* the warm's
     * then-unbounded retry a single resting corner stopped every upload for the rest of the
     * session. The retry is bounded now (see `#scheduleWarm`), so the lockout is gone without
     * thawing — the cache simply waits for the cursor to move, which is a pause in speculative work
     * and not a stall in anything the reader is looking at.
     */
    if (folding) {
      curl.textures.freeze(
        turning ? [faces.baseLeft, faces.baseRight, faces.leafFront, faces.leafBack] : [],
      );
    } else {
      curl.textures.thaw();
    }

    /*
     * Two classes, and the guard below covers neither of them.
     *
     * `#glKey` exists to skip work that costs something, and `classList.toggle` with the value it
     * already holds costs nothing — the browser compares before it writes. Putting the toggles
     * behind the guard is what once let the flap slot and the canvas disagree: two states, two
     * keys, one of them stale.
     */
    /*
     * `is-canvas` says "the canvas is the painter here", and only the fold is painted by it.
     *
     * It was the literal `true`, for every mode, and the stylesheet takes it as licence to hide
     * every page element — so the seven effects that are *not* the fold were hidden along with
     * the one that is. `#paintFold` hands them all to `#paintMotion` and returns before any
     * `draw()`, so the DOM slots it was transforming were invisible while the canvas, which
     * preserves its drawing buffer, went on showing the frame from before the turn. Slideshow,
     * cards, coverflow and onepage were hard cuts on every machine that has WebGL2 — they
     * animated only where the renderer had declined to start, which is the one configuration
     * nobody develops on.
     *
     * The mode is the whole of the condition. Everything else that hangs off this class — the
     * hidden pages, the hidden canvas on the other side of it, the overlays lifted above it —
     * follows from the same fact and cannot disagree with it.
     */
    this.#inner.classList.toggle("is-canvas", this.mode === "fold");
    /*
     * Overlays step aside while a sheet is moving. A video or an iframe cannot be sampled into a
     * texture and cannot be clipped by a mesh, so one left up mid-turn renders square, straight
     * through the crease. Hidden, never detached: pulling an iframe out of the tree reloads it,
     * and a video would restart from the top on every page turn.
     *
     * "While a sheet is moving" is what the stylesheet's own comment on `.is-turning` says, and
     * it was `folding` here — so a peel qualified. Bringing the cursor within the grab radius
     * hid every video, iframe and audio control on the spread, and hid them with `visibility`,
     * which stops nothing: the media went on playing, audible, with no picture and no controls to
     * stop it with. Moving the cursor away brought them back. Nothing about a 4% corner lift
     * needs an overlay out of the way — the mesh is not near it.
     */
    this.#inner.classList.toggle("is-turning", turning);

    const key = Object.values(faces).join(",");
    if (key === this.#glKey) return;
    this.#glKey = key;

    /*
     * On the frame a turn arms, get its faces onto the GPU now.
     *
     * `#glKey` changing is exactly "the set of pages on screen changed", which for a starting turn
     * is the one moment the destination spread becomes known. Waiting for the idle callback here is
     * waiting until after the turn — see the exemption above.
     *
     * `folding`, so a peel arms it too — the one place in this method a peel is still treated like
     * a turn, and deliberately. The corner lifts over the same four faces a turn would use, so
     * without this the sliver of verso and revealed page under a hovered corner draws as flat
     * paper until an idle pass gets to it. Uploading here rather than later also means the pages
     * are already resident if the hover becomes a grab, which is most of what a hover is.
     */
    if (folding) this.#warmTextures();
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
      if (this.mode !== "fold") {
        this.#resetMotion();
        // And no draw. In every other effect the canvas is hidden and the DOM pages are the
        // picture, so a resting frame drawn into it is a full spread's worth of GPU work with
        // nothing on the other end of it.
        return;
      }
      // The canvas owns the resting frame too, so a rest is a draw like any other.
      this.#curlAlive()?.draw(null);
      return;
    }

    if (this.mode !== "fold") {
      this.#paintMotion(turn);
      return;
    }

    /*
     * One painter.
     *
     * The 2D fold used to live here — two clip paths, the flap's transform, a gloss gradient and
     * its settle ramp, a quantised drop-shadow filter — and it is gone, along with everything that
     * existed to make it and the canvas agree about one frame. Most of the defects of the last few
     * days were that agreement failing: a flap slot lit for a renderer that was not drawing it,
     * page content bleeding past a clip the mesh does not need, a colour handover between two paths
     * that had to be byte-identical, a rim that broke that identity, an overlay composited above a
     * canvas at ten times the frame cost.
     *
     * `GLOSS_FADE`, `#glossAngle` and `#flapLift` go with it. The gloss was a fixed gradient that
     * had to be faded out before the commit or it tinted the landed page; lighting taken off the
     * surface converges on flat-page shading by itself as the radius runs to zero, which it does at
     * both ends of every turn. There is nothing to fade.
     *
     * With no WebGL2 there is no fold at all — the page images sit there and a turn is a swap. See
     * `#initCurl`.
     */
    this.#curlAlive()?.draw(turn);
    this.#fitSheet(turn);
  }

  /**
   * Keep the book's paper and drop shadow inside the turning leaf, on a spread with one side only.
   *
   * Opening the cover, closing onto the back page and their reverses each turn a leaf over or off a
   * half that has no page under it, and the renderer draws that half transparent: the desk, with the
   * leaf's cast shadow on it. `#rescale` sizes the sheet — the box carrying the paper, the halo and
   * the drop shadow — once per turn, and on the closing turns it is a full spread, because the leaf
   * starts out lying there. So as the board swung away the shadow went on outlining the page it had
   * left, round a patch of the desk's brightest highlight: reported with a screenshot as "a trace of
   * page on the first and last page". On the opening turns it was the other way about — no shadow
   * under the half the cover was landing on until the commit added it in one frame.
   *
   * Per frame, the empty half's edge of the sheet now sits where the leaf certainly reaches
   * (`leafCover`, an inner bound), so the shadow retreats with a closing board and grows under an
   * opening one, and nothing of the sheet is ever outside the leaf. `#rescale` puts the at-rest
   * edges back when the turn ends, since that changes the structure key.
   */
  #fitSheet(turn: TurnState): void {
    if (!this.spread || turn.peel) return;
    const cover = this.#curlAlive()?.cover();
    if (!cover) return;
    const faces = this.#glFaces;
    // A forward turn lifts the right-hand page, so the right half is the one being left.
    const leavingRight = turn.dir > 0;
    const edge = (covered: number) => `${(50 - 50 * covered).toFixed(3)}%`;
    if (faces.baseLeft < 0) {
      const left = edge(leavingRight ? cover.destination : cover.origin);
      if (this.#sheet.style.left !== left) this.#sheet.style.left = left;
    }
    if (faces.baseRight < 0) {
      const right = edge(leavingRight ? cover.origin : cover.destination);
      if (this.#sheet.style.right !== right) this.#sheet.style.right = right;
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
  #scheduleWarm(retry = false): void {
    this.#cancelWarm();
    if (!retry) this.#warmTries = 12;
    const run = () => {
      this.#warmIdle = 0;
      this.#warmTimer = 0;
      /*
       * Pushed back by a *turn*, and bounded like every other retry here.
       *
       * Two things were wrong with `if (this.#turn !== null) { reschedule; return; }`.
       *
       * It tested `#turn`, which is also non-null for a resting peel — and a peel rests for
       * as long as a cursor sits near a corner, which can be the rest of the session. So the
       * warm rescheduled itself every 400ms for ever and its actual body never ran once.
       * Nothing about a peel is a reason to defer: the deferral exists because building DOM
       * and uploading textures underneath a *moving* fold costs the frames the movement is
       * made of, and a lifted corner is not moving.
       *
       * And it did not spend a try, so this branch was the one path out of `#warmTries` — a
       * counter whose whole purpose is that no page can keep an idle callback alive
       * indefinitely. The budget is shared on purpose rather than given its own counter: a
       * turn is about a second, so a turn eats two or three of the twelve, and the commit at
       * the end of it calls `#scheduleWarm()` without `retry` and refills them.
       */
      if (this.#turning()) {
        if (this.#warmTries-- > 0) this.#scheduleWarm(true);
        return;
      }
      this.#prefetch();
      // Mount them too, not just build them. `#paint` is what puts a built page into
      // its slot, and the commit ran it before these existed — so without this they
      // were mounted by the *next* turn's first paint, and their first layout and
      // raster landed inside the fold instead of before it.
      this.#paint();
      /*
       * And upload them, in the same idle window and for the same reason. Last, because `#paint`
       * has just mounted the pages a turn will need, so their images are decoded and an upload is
       * a copy rather than a decode.
       *
       * Retried until every wanted page is resident, which is the half of this that was missing.
       * Running the warm once at load looked like enough and is not: the pages' images are still
       * downloading at that point, `#warmTextures` skips anything undecoded, and nothing asked
       * again until the next commit. Measured on a local production build, the textures landed
       * between three and four seconds after load purely by luck — a stray `ResizeObserver`
       * callback re-running the pass — and a reader who dragged before then got a spread of blank
       * paper. On a slow connection they would get several.
       */
      if (!this.#warmTextures() && this.#warmTries-- > 0) this.#scheduleWarm(true);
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

  /**
   * Push the pages a turn will need into GPU memory, at rest.
   *
   * **Never on the first frame of a turn**, which is why this is called from the idle
   * warm-up and why the cache refuses uploads while `#turn` is set. The viewer has paid
   * for this lesson twice at the DOM level: the `opacity: 0.001` rule in `styles.css`
   * exists because Chrome declined to raster a transparent flap and then rastered it on
   * the opening frame of every turn, measured at 573ms. A `texImage2D` of a 1600px page is
   * the same mistake with a bigger constant.
   *
   * Decoded from the page's bytes — the HTTP cache's copy when the pool's `<img>` has loaded it —
   * and never by building a page here: building one is DOM work, and this runs in an idle
   * callback that is not the place to do it. A page the pool has not built yet is decoded from
   * its URL, which is what lets back-to-back turns find their pages resident.
   */
  /**
   * Upload a page's blur placeholder, so a page whose image has not arrived is drawn as
   * itself-out-of-focus rather than not drawn at all.
   *
   * This is the canvas path's half of a promise the DOM path already makes. `pages.ts` puts
   * the manifest's LQIP on the page div deliberately — "the blur placeholder lives on the
   * page, not the image" — and `styles.css` then hides that div under `.is-canvas`, which its
   * own comment notes "is what takes its LQIP background out". With one painter and no
   * placeholder, `#drawFlat` refuses to draw a page it has no texture for, `draw()` has
   * already cleared the buffer, and the reader sees `--fb-paper` through the hole until the
   * upload lands. That is the blank spread this fixes: measured on a throttled jump, both
   * pages of the destination reading rgb(251,250,247) with `incomplete: true`, for as long as
   * the images took to arrive.
   *
   * Keyed by the LQIP's own URI, so `stale()` reports the real page as still owed and the
   * warm replaces this the moment it decodes. A placeholder is never uploaded over anything —
   * checked again inside the callback, because the real texture may land first.
   *
   * Refused mid-turn like any other upload, by the cache's freeze. That is the right side to
   * err on: the fix is for the frames before a turn, and a `texImage2D` on the opening frame
   * is the stall the whole warm exists to avoid.
   */
  #warmPlaceholder(index: number): void {
    const curl = this.#curlAlive();
    if (!curl || curl.textures.get(index)) return;

    const lqip = this.#manifest.pages[index]?.lqip;
    // A manifest written before LQIPs, or a page the encoder could not make one for. Nothing
    // to show, and the hole is what it was.
    if (!lqip) return;

    let image = this.#lqip.get(index);
    if (!image) {
      image = new Image();
      image.src = lqip;
      this.#lqip.set(index, image);
    }

    const put = () => {
      const live = this.#curlAlive();
      // Re-checked: between asking and answering, the page's own texture may have landed, and
      // uploading the blur over it would be a downgrade a reader would see.
      if (!live || live.textures.get(index)) return;
      if (image.naturalWidth === 0) return;
      if (live.textures.upload(index, image, lqip)) this.#paintFold();
    };

    if (image.complete) put();
    else image.addEventListener("load", put, { once: true });
  }

  #warmTextures(): boolean {
    const curl = this.#curlAlive();
    if (!curl) return true;

    /*
     * Only the pages the next turn can possibly need — and this bound is the whole point.
     *
     * The first version walked the built-page pool, which holds 24 pages. The texture cache
     * holds 8. So every idle pass uploaded two dozen 1600×2265 textures, evicted sixteen of
     * them on the way, and found them missing again on the next pass — an unbounded upload
     * loop dressed up as a cache. It cost `npm run accept`'s "long, riffled · DPR1" case its
     * entire 114-second budget.
     *
     * What a turn can actually reach is six pages: the two on screen, and the verso and the
     * revealed page for each direction. Six fits under the cap with room to spare, so nothing
     * warmed here evicts anything else warmed here, and a second pass finds its work done.
     */
    const k = this.#leaf;
    const { left, right } = spreadAt(k, this.spread, this.rtl);
    /*
     * Mid-turn, only the pages the turn is about; at rest, the six a turn could reach.
     *
     * The speculative half is the half the freeze exists to hold back — building and uploading pages
     * for a gesture that has not happened yet, on the frames of one that has. The turn's own faces
     * are a different thing and the cache exempts them.
     *
     * A peel counts as rest here, matching the freeze in `#syncGl`. Asking `this.#turn` narrowed a
     * hovered corner to the four faces it happens to lift, which is a subset of the six, and left
     * the other two permanently unwarmed for as long as the cursor stayed put.
     */
    const wanted = this.#turning()
      ? [...new Set([
          this.#glFaces.leafFront,
          this.#glFaces.leafBack,
          this.#glFaces.baseRight,
          this.#glFaces.baseLeft,
          ...this.#onward(),
        ])]
      : this.spread
        ? [right, left, 2 * k + 1, 2 * k + 2, 2 * k - 2, 2 * k - 3]
        : [right, k + 1, k - 1];

    let pending = false;
    for (const index of wanted) {
      if (index < 0 || index >= this.#manifest.pageCount) continue;
      const from = this.#textureSource(index);
      if (!from || !curl.textures.stale(index, from)) continue;

      /*
       * Decoded already, on an earlier pass the freeze turned away — see `#ready`. Uploaded now if
       * the cache will take it, which mid-turn means this page has become one of the turn's faces.
       */
      const ready = this.#ready.get(index);
      if (ready && ready.from !== from) this.#dropReady(index);
      else if (ready) {
        if (curl.textures.upload(index, ready.bitmap, from)) {
          this.#dropReady(index);
          this.#paintFold();
        } else {
          pending = true;
        }
        continue;
      }

      pending = true;
      // Something to draw in the meantime, rather than a hole through to the stage. A no-op once
      // anything for this page is resident, so it never covers a real texture.
      this.#warmPlaceholder(index);
      if (this.#decoding.has(index)) continue;

      /*
       * Decoded off-thread first, then uploaded — 12ms of main thread becomes 2.6ms.
       *
       * Asynchronous, so this pass hands off rather than finishing. It reports `pending` and returns:
       * the bitmap arrives on a later task, uploads there, and repaints. That is why the retry budget
       * exists and why it is bounded — the warm genuinely takes several passes to complete rather
       * than one, by design.
       *
       * Decoded from the page's URL, not from its `<img>`, and that is what lets a page reach the GPU
       * before the pool has built it. The pool is built only in an idle callback between turns, and
       * this used to skip any page it had not built: a reader turning back to back left no idle time,
       * so every turn opened onto pages with nothing but their 20×26 placeholder resident, and kept
       * it for the whole turn. Measured on the production build at a press every 700ms — a reader
       * pressing again once the page looks still — 46–60 of 60 frames of a turn drew a placeholder.
       */
      this.#decoding.add(index);
      void decodeForUpload(from).then((bitmap) => {
        this.#decoding.delete(index);
        const live = this.#curlAlive();
        /*
         * Closed on the way out as well, which the early return skipped.
         *
         * An ImageBitmap holds its pixels outside the JS heap and is released only by
         * `close()`, so returning here dropped the last reference to a decoded 1600×2265
         * page — about 14MB — with nothing left able to free it. Reached whenever the
         * renderer goes away between the request and the answer, which is exactly the two
         * cases that matter: `destroy()` while a warm is in flight, and a lost context.
         * The warm asks for up to six pages at once, so a book torn down mid-pass
         * stranded up to six of them, and the reader who closed one book to open another
         * paid for it in the second.
         */
        if (!live) {
          bitmap?.close();
          return;
        }
        if (!bitmap) {
          // The bytes could not be had or would not decode — a CSP, an asset origin without CORS.
          // The element is the slower path every page took before, if it is loaded and is this
          // variant; otherwise the next pass asks again.
          const image = this.#built(index)?.image;
          if (image?.complete && image.naturalWidth > 0 && (image.currentSrc || image.src) === from) {
            if (live.textures.upload(index, image, from)) this.#paintFold();
          }
          return;
        }
        if (live.textures.upload(index, bitmap, from)) {
          // The bitmap owns GPU-side memory until released, and nothing else will.
          bitmap.close();
          this.#paintFold();
          return;
        }
        // Turned away by the freeze: a page decoded during a turn for the turn after it. Held, so
        // the next pass uploads it in one copy instead of fetching and decoding it again.
        this.#holdReady(index, bitmap, from);
      });
    }

    /*
     * Repaint, because a texture that arrives after the frame that needed it changes nothing on its
     * own.
     *
     * The canvas is the only painter and its drawing buffer is preserved, so the frame drawn before
     * the uploads finished is the frame that stays on screen — for ever, since nothing redraws a
     * book at rest. That is the blank cream spread: textures resident, faces resolved, three frames
     * drawn, all of them before there was anything to draw. One repaint closes it.
     */
    return !pending;
  }

  /** The page pool's element for a page, in whichever role holds it. */
  #built(index: number) {
    return (
      this.#pool.get(`right:${index}`) ??
      this.#pool.get(`left:${index}`) ??
      this.#pool.get(`under:${index}`) ??
      this.#pool.get(`flap:${index}`)
    );
  }

  /**
   * The URL a page's texture should come from.
   *
   * The element's `currentSrc` when there is one: it is the variant the browser actually chose off
   * the srcset, so a texture uploaded at 1x is replaced when the same page later paints at 2x or
   * swaps to its zoom raster. Keyed on the page index alone, a magnified page would keep its
   * fit-size texture and come out soft — see `TextureCache.stale`.
   *
   * With no element yet, the variant that srcset (`compact 1x, screen 2x`) would choose on this
   * display, resolved the way `currentSrc` is, so the element that is built later finds the texture
   * already current rather than stale.
   */
  #textureSource(index: number): string | null {
    const image = this.#built(index)?.image;
    if (image?.currentSrc) return image.currentSrc;
    if (image?.complete && image.naturalWidth > 0 && image.src) return image.src;
    const page = this.#manifest.pages[index];
    if (!page) return null;
    const dpr = typeof devicePixelRatio === "number" ? devicePixelRatio : 1;
    const url = page.images.compact && dpr <= 1 ? page.images.compact : page.images.screen;
    try {
      return new URL(url, document.baseURI).href;
    } catch {
      return url;
    }
  }

  /**
   * The pages past the end of the turn in flight — the ones the *next* turn in the same direction
   * will lift and reveal, and the ones behind for a reversal.
   *
   * Decoded while this turn runs, because a reader turning back to back starts the next turn at
   * this one's commit and leaves no idle callback in between. Decoding is off the main thread and
   * costs the fold nothing; the upload is held by the freeze until the page is a face or the book
   * is at rest.
   */
  #onward(): number[] {
    const turn = this.#turn;
    if (!turn || turn.peel) return [];
    const k = clamp(this.#leaf + this.#readingDir(turn.dir), 0, this.leafCount);
    return this.spread ? [2 * k + 1, 2 * k + 2, 2 * k - 2, 2 * k - 3] : [k + 1, k - 1];
  }

  /**
   * Decoded pages the texture cache's freeze turned away, waiting to be uploaded.
   *
   * Bounded, because each holds a decoded page outside the JS heap (about 13MB at 1600×2071) and a
   * reader who reverses direction leaves the onward pages of the abandoned direction here. Oldest
   * first, so the bound drops those.
   */
  #holdReady(index: number, bitmap: ImageBitmap, from: string): void {
    this.#dropReady(index);
    this.#ready.set(index, { bitmap, from });
    while (this.#ready.size > READY_LIMIT) {
      const oldest = this.#ready.keys().next().value as number;
      this.#dropReady(oldest);
    }
  }

  #dropReady(index: number): void {
    this.#ready.get(index)?.bitmap.close();
    this.#ready.delete(index);
  }

  #prefetch(): void {
    /*
     * Derived from the leaf, not from an offset off `currentPage`.
     *
     * The offsets were `[span, span + 1, -span, -1]`, and on any interior spread they are
     * right: `currentPage` is `2k - 1` there, so they land on `2k+1`, `2k+2`, `2k-3` and
     * `2k-2` — the verso and the revealed page for a turn in each direction, which is the
     * set this exists to fetch.
     *
     * At leaf 0 they are not, and leaf 0 is the cover. There is no left page, so
     * `firstVisiblePage` clamps `2k - 1` from -1 up to 0, and every offset then lands one
     * page short of where it meant to: the same arithmetic fetched pages 2 and 3 and skipped
     * page 1. Page 1 is the verso of the cover — the flap of the very first turn every
     * reader of every book makes. The one turn guaranteed to happen was the one turn not
     * warmed, and it is the turn a reader forms their impression of the book on.
     *
     * Reading `#leaf` needs no clamp, and it is the same arithmetic `#prebuild` and
     * `#warmTextures` already spell out, so the three cannot quietly disagree again.
     */
    const k = this.#leaf;
    const wanted = this.spread
      ? [2 * k + 1, 2 * k + 2, 2 * k - 2, 2 * k - 3]
      : [k + 1, k + 2, k - 1];

    for (const index of wanted) {
      const page = this.#manifest.pages[index];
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
      /*
       * Both directions, as the spread branch below has always done.
       *
       * This built `k + 1` and nothing else, so in slideshow, cards, coverflow and onepage —
       * every effect that reads one page at a time — a backward turn was the case the
       * comment above says must not happen: the page, its links and its text layer
       * constructed inside the first frame of the motion, and its image decoded there too,
       * because `#warmTextures` skips any page the pool does not hold. It asks for `k - 1`
       * (see its `wanted` list) and never found it.
       *
       * `#layout()`'s backward branch puts `k - 1` in both the under slot and the flap, the
       * same page in two roles — single-page mode has no verso — and the pool is keyed by
       * role, so both are built. That is one page element more than strictly needs to exist
       * and the reason the pool is keyed that way at all; see `#pageElement`.
       */
      this.#pageElement("under", this.#leaf + 1);
      this.#pageElement("flap", this.#leaf + 1);
      this.#pageElement("under", this.#leaf - 1);
      this.#pageElement("flap", this.#leaf - 1);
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

  /**
   * Is there a readable page at this index?
   *
   * Bounded by the *window*, not just the document. `minLeaf` and `leafCount` snap to whole
   * leaves, so a window starting on an even page shares its first leaf with the odd page
   * before it — and that page was excluded on purpose. Answering `false` here renders the
   * half empty, which is the same thing that already happens on either side of a cover, so
   * `solo`, `#centreAt` and the paper slab all treat a windowed opening spread exactly as
   * they treat the cover: the book narrows to its one real leaf and centres it.
   */
  #hasPage(index: number): boolean {
    if (index < 0 || index >= this.#manifest.pageCount) return false;
    const { first, last } = this.pageWindow;
    return index >= first && index <= last;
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
    // `dir` is geometry; this is a leaf delta, so it reads in the reading direction.
    const turned =
      this.#leaf + (this.#turn ? p0 * this.#readingDir(this.#turn.dir) : 0);
    /*
     * Across the readable range, not the whole document.
     *
     * `#railWidth` in the viewer got this treatment and this did not. On a book published
     * showing pages 40-60 the stacks opened part-spent — a third of the block already
     * behind the spine for pages the reader has not been given — which reads as a document
     * they have started rather than one that begins here.
     */
    const span = this.leafCount - this.minLeaf;
    const p = span > 0 ? clamp((turned - this.minLeaf) / span, 0, 1) : 0;

    /*
     * Read sheets pile up behind the spine, so the stack on the bound side grows as `p`
     * does — and that side is the left in an LTR book and the right in an RTL one. Mirrored
     * here rather than at the two clip writes below, so there is one place where "which
     * side has been read" is decided.
     */
    const done = min + (max - min) * p;
    const togo = min + (max - min) * (1 - p);
    const left = this.rtl ? togo : done;
    const right = this.rtl ? done : togo;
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
    /*
     * A page leaving a slot stops making noise, and it has to be stopped here.
     *
     * `replaceChildren` detaches the outgoing page, and a detached `<video>` or `<audio>`
     * goes on playing perfectly happily — the element is still alive, still in `#pool`, and
     * nothing is left holding it that would think to pause it. Every other stop in the
     * viewer hangs off `onMotion(true)`, which a jump does not fire, so the way to hear this
     * was to leave a spread with a playing video by any route other than turning a page: the
     * contents panel, a thumbnail, a page link, the URL hash. The video vanished and kept
     * talking, and the only way to stop it was to navigate back to it.
     *
     * Pausing on detach rather than at each of those call sites because detaching is the
     * moment the page stops being on screen, and it is the one moment all of them share.
     * The under and flap slots are covered too — nothing ever starts their media, since
     * `#resumeOverlays` only reaches the two flat slots, so this costs an empty
     * `querySelectorAll` on a slot that is being cleared anyway.
     */
    if (slot.firstChild && slot.firstChild !== element) pauseOverlays(slot);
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
  /**
   * Mount the verso's page into the flap slot, so its image can be uploaded.
   *
   * Nothing paints it. It is here because `texImage2D` uploads from a decoded `<img>` and the
   * browser's decoder is the one worth using — building the element is how the bytes get decoded.
   * The slot was a mirrored, reflected, gloss-covered stand-in for the back of a sheet; now the
   * mesh has a back, and this is a texture source.
   */
  #fillMirror(index: number): void {
    const element = index >= 0 ? this.#pageElement("flap", index) : null;
    if (!element) {
      this.#slots.flap.replaceChildren();
      return;
    }
    // Re-parenting an entire page subtree forces a fresh layout and can restart a decode, so it
    // happens only when the page actually changes.
    if (this.#slots.flap.firstChild !== element) {
      this.#slots.flap.replaceChildren(element);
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
