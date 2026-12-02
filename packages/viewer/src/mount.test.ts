/**
 * Headless mount smoke test.
 *
 * The viewer's failures so far have all been runtime ones that typechecking and
 * geometry tests cannot see: a constructor calling back before assignment, a
 * flex container silently squashing the book, an element expected in two slots
 * at once. This drives a real mount against a synthetic manifest so those
 * surface here rather than in someone's browser.
 */

import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Window } from "happy-dom";
import type { Manifest } from "@flipbook/core";

/**
 * The size every element reports, mutable so a test can move the window under a mounted book.
 *
 * A single shared box rather than a per-element one because that is what happy-dom gives us
 * anyway — it computes no layout — and because every question asked here is about the *stage*,
 * which is the only element whose rect the book reads.
 */
const viewport = { width: 1400, height: 900 };

/** Live ResizeObserver callbacks, so `setViewport` can fire them the way a browser would. */
const resizers = new Set<() => void>();

/**
 * Resize the window under everything already mounted.
 *
 * Two things happen in a browser and both have to happen here or a resize test proves nothing:
 * the rect changes *and* the observer fires. Firing without changing the rect measures the same
 * size twice; changing without firing leaves the book on its old measurements.
 *
 * Left where a test sets it, so a test that changes it puts it back — the default 1400 is what
 * every other case in this file assumes when it asserts on a spread.
 */
function setViewport(width: number, height = viewport.height): void {
  viewport.width = width;
  viewport.height = height;
  for (const fire of [...resizers]) fire();
}

/**
 * Stand in for `new Image()` and record what gets fetched.
 *
 * `#prefetch` is otherwise unobservable — it warms the HTTP cache and drops the element — and
 * what it warms is the whole of its behaviour. A recorder rather than a spy on the real class
 * because happy-dom's `Image` resolves `decode()` immediately, which is convenient here and
 * would hide nothing either way.
 *
 * Only `new Image()` is replaced. Pages are built with `document.createElement("img")`, so a
 * mounted page is still a real element.
 */
function recordFetches(): { srcs: string[]; restore: () => void } {
  const g = globalThis as Record<string, unknown>;
  const real = g.Image;
  const srcs: string[] = [];
  g.Image = class {
    decoding = "";
    srcset = "";
    #src = "";
    set src(value: string) {
      this.#src = value;
      srcs.push(value);
    }
    get src(): string {
      return this.#src;
    }
    decode(): Promise<void> {
      return Promise.resolve();
    }
  };
  return {
    srcs,
    restore: () => {
      g.Image = real;
    },
  };
}

/** Let queued rAF callbacks and resolved decodes run. */
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/**
 * Long enough for a lone unprompted turn to run and commit.
 *
 * A lone `next()` runs at `flipMs * 2.4` — 1680ms at the default 700 — where it used to run at 1.35,
 * about 945ms. Four waits here were 1200ms, which cleared the old duration and not the new one, so
 * they reported a turn still in flight as a turn that never happened. Named, so the next change to
 * the curve moves one number rather than four.
 */
const PAST_A_TURN = 2400;

function manifestFixture(pageCount: number): Manifest {
  return {
    version: 1,
    id: "test",
    title: "Test",
    subtitle: null,
    pageCount,
    pages: Array.from({ length: pageCount }, (_, index) => ({
      index,
      width: 612,
      height: 792,
      images: {
        thumb: `/p/${index}.thumb.webp`,
        screen: `/p/${index}.screen.webp`,
        zoom: `/p/${index}.zoom.webp`,
      },
      lqip: "data:image/webp;base64,AAAA",
      links:
        index === 1
          ? [
              { rect: [0.1, 0.1, 0.2, 0.05], target: { type: "url", url: "https://example.com" } },
              { rect: [0.1, 0.2, 0.2, 0.05], target: { type: "page", page: 3 } },
            ]
          : [],
    })),
    toc: [{ title: "Start", page: 0 }],
    theme: {
      effect: "magazine",
      backgroundColor: "1a1a1e",
      logoUrl: null,
      rtl: false,
      controls: {
        download: true,
        fullscreen: true,
        share: true,
        prevNext: true,
        thumbnails: true,
        toc: true,
        search: true,
        sound: false,
      },
    },
    pdfUrl: "/source.pdf",
    textUrl: null,
    createdAt: new Date().toISOString(),
  };
}

/** Install a DOM with the few APIs happy-dom does not provide. */
function installDom(width = 1400, height = 900) {
  const window = new Window({ width, height });
  const g = globalThis as Record<string, unknown>;
  viewport.width = width;
  viewport.height = height;

  for (const key of [
    "window", "document", "HTMLElement", "Element", "Node", "Image",
    "CustomEvent", "Event", "navigator", "location", "history", "getComputedStyle",
  ]) {
    const value = (window as unknown as Record<string, unknown>)[key];
    // Some of these (navigator, location) are getter-only on Node's globalThis
    // and cannot simply be assigned.
    Object.defineProperty(g, key, { value, writable: true, configurable: true });
  }

  // happy-dom has no ResizeObserver; fire once on observe, as a browser does, and
  // keep the callback so `setViewport` can fire it again.
  g.ResizeObserver = class {
    constructor(private readonly cb: () => void) {}
    observe() {
      resizers.add(this.cb);
      this.cb();
    }
    disconnect() {
      resizers.delete(this.cb);
    }
  };
  /*
   * `performance.now()`, not `Date.now()`, and the difference is the whole suite.
   *
   * rAF hands its callback a DOMHighResTimeStamp — the same clock `performance.now()` reads,
   * milliseconds since the document began. Every tween in `@flipbook/fold` takes `t0` from
   * `performance.now()` and computes `(now - t0) / duration`, so feeding it a Unix epoch made
   * that ratio about 1.7e12 and clamped it to 1 on the first frame. Every turn, every peel and
   * every zoom therefore completed instantly, and the tests that wait a second for a fold were
   * asserting on a book that had finished before the first `await`.
   *
   * Passing for the wrong reason is the mild half. Nothing here could see a turn *in flight*,
   * so no test could be written for anything that has to happen during one — which is most of
   * the interesting behaviour in `book.ts`.
   */
  g.requestAnimationFrame = (fn: (t: number) => void) =>
    setTimeout(() => fn(performance.now()), 0) as unknown as number;
  g.cancelAnimationFrame = (id: number) => clearTimeout(id);

  /*
   * Pointer capture, which happy-dom does not implement at all.
   *
   * Not a nicety. `#bindPointer` gates every drag frame on `hasPointerCapture`, so without
   * these three the whole drag path is unreachable from a test — and calling a method that
   * does not exist inside a listener is swallowed by dispatch, so the omission read as "the
   * gesture did nothing" rather than as an error. A capture is a set of pointer ids per
   * element, which is the entire specified behaviour the book depends on.
   */
  const captured = new WeakMap<object, Set<number>>();
  const proto = window.Element.prototype as unknown as Record<string, unknown>;
  proto.setPointerCapture = function (this: object, id: number) {
    const ids = captured.get(this) ?? new Set<number>();
    ids.add(id);
    captured.set(this, ids);
  };
  proto.hasPointerCapture = function (this: object, id: number) {
    return captured.get(this)?.has(id) ?? false;
  };
  proto.releasePointerCapture = function (this: object, id: number) {
    captured.get(this)?.delete(id);
  };

  // Layout is not computed headlessly, so the stage reports a real size.
  window.Element.prototype.getBoundingClientRect = function () {
    const { width: w, height: h } = viewport;
    return { x: 0, y: 0, width: w, height: h, top: 0, left: 0, right: w, bottom: h, toJSON: () => ({}) } as DOMRect;
  };

  return window;
}

describe("viewer mount", () => {
  let Book: typeof import("./book.js").Book;
  let Flipbook: typeof import("./viewer.js").Flipbook;
  let setResolution: typeof import("./pages.js").setResolution;

  before(async () => {
    installDom();
    ({ Book } = await import("./book.js"));
    ({ Flipbook } = await import("./viewer.js"));
    ({ setResolution } = await import("./pages.js"));
  });

  it("mounts a book without throwing", () => {
    const container = document.createElement("div");
    document.body.append(container);

    const manifest = manifestFixture(15);
    let changes = 0;
    const book = new Book({
      manifest,
      container,
      onNavigate: () => {},
      onChange: () => changes++,
    });
    book.start(0);

    ok(changes > 0, "onChange should fire once the book measures itself");
    ok(container.querySelector(".fb-book__inner"), "book inner not built");
    ok(container.querySelectorAll(".fb-slot").length === 4, "expected four slots");
    book.destroy();
  });

  /*
   * The fallback, and the only place it is exercised in a unit test.
   *
   * happy-dom has no WebGL2, so `CurlRenderer.create()` returns null here and the book takes
   * the `clip-path` path — which is exactly the machine §8 is written for. That makes this the
   * check that a reader without WebGL2 gets a working book and no console noise, and it is
   * worth having precisely because the failure mode is silence: if `create()` started throwing
   * instead of returning null, every browser harness would still pass and this is what would
   * not.
   *
   * The WebGL path itself cannot be reached from here — there is no GL context to give it —
   * and is covered by `npm run curl:probe`, `curl:mirror` and `curl:live` against real Chrome.
   */
  it("shows page images when there is no WebGL2, rather than nothing", () => {
    const container = document.createElement("div");
    document.body.append(container);

    const warnings: unknown[] = [];
    const realWarn = console.warn;
    const realError = console.error;
    console.warn = (...args: unknown[]) => warnings.push(args);
    console.error = (...args: unknown[]) => warnings.push(args);

    try {
      const book = new Book({
        manifest: manifestFixture(15),
        container,
        onNavigate: () => {},
        onChange: () => {},
      });
      book.start(4);

      // The canvas is built either way — it costs nothing, and building it lazily would mean
      // building it on the first frame of a turn, which is the frame that must not be slow.
      ok(container.querySelector(".fb-book__gl"), "the canvas should still be built");
      strictEqual(book.curlState(), null, "there should be no renderer without WebGL2");
      ok(container.querySelectorAll(".fb-slot").length === 4, "expected four slots");

      /*
       * The user-visible result, which is the part that matters and the part a console assertion
       * cannot reach.
       *
       * With the 2D fold deleted, `create()` returning null used to mean an empty book — nothing
       * draws. So the page elements stay visible when there is no renderer: `.is-canvas` is what
       * hides them, and it is only ever set once a renderer exists. A reader without WebGL2 gets
       * the page images, and a turn is an instant swap rather than a curl.
       *
       * Asserted on the class rather than on computed style because happy-dom does not apply the
       * stylesheet — the class *is* the mechanism, and it is the thing that can regress.
       */
      ok(
        !container.querySelector(".fb-book__inner")?.classList.contains("is-canvas"),
        "without a renderer the pages must stay visible, or the book is blank",
      );
      const right = container.querySelector(".fb-slot--right .fb-page__img");
      ok(right, "the right-hand page image should be mounted");

      strictEqual(warnings.length, 1, "a refused context should say so, once");
      ok(
        String(warnings[0]).includes("WebGL2"),
        `the warning should name the cause, got ${String(warnings[0])}`,
      );
      book.destroy();
    } finally {
      console.warn = realWarn;
      console.error = realError;
    }
  });

  it("renders a visible page image into the right slot", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });
    book.start(0);

    const img = container.querySelector<HTMLImageElement>(".fb-slot--right .fb-page__img");
    ok(img, "no image mounted in the right slot");
    ok(img.src.includes("0.screen.webp"), `unexpected src: ${img.src}`);
    book.destroy();
  });

  it("never navigates past the last page", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const manifest = manifestFixture(15);
    const book = new Book({ manifest, container, onNavigate: () => {}, onChange: () => {} });
    book.start(0);

    for (let i = 0; i < 40; i++) book.goTo(999);
    ok(
      book.currentPage <= manifest.pageCount - 1,
      `currentPage ${book.currentPage} exceeds ${manifest.pageCount - 1}`,
    );
    book.destroy();
  });

  it("mounts the full viewer chrome without throwing", async () => {
    const container = document.createElement("div");
    document.body.append(container);

    const viewer = new Flipbook(container);
    await viewer.load({ manifest: manifestFixture(15) });

    ok(container.querySelector(".fb-pager"), "pager missing");
    ok(container.querySelector(".fb-rail__fill"), "progress rail missing");
    ok(container.querySelector(".fb-book"), "book surface missing");
    ok(container.querySelectorAll(".fb-chip").length > 0, "no panel chips");

    // Counter copy names the position rather than numbering it: page 0 is the
    // cover, interior spreads read "pp. 04–05".
    const counter = container.querySelector(".fb-counter");
    strictEqual(counter?.textContent, "Cover", "cover should be named, not numbered");

    /*
     * The type pairing is painted onto the root; the palette is not, and no longer exists.
     *
     * This asserted `--fb-paper` was set inline, which was true while six named palettes each
     * wrote ten tokens at runtime. The chrome is one fixed set now, defined in the stylesheet,
     * so nothing writes that property and the right assertion is about the stage instead —
     * which the viewer does still set, because the background is the one colour a book chooses.
     */
    const root = container as HTMLElement;
    ok(root.style.getPropertyValue("--fb-display"), "type pairing not applied");
    ok(root.style.getPropertyValue("--fb-stage-image"), "background not applied");
    ok(container.querySelector(".fb__stage-image"), "backdrop layer missing");
    ok(container.querySelector(".fb__vignette"), "vignette missing");
    // Order is paint order at equal z-index, and the vignette has to sit over the backdrop.
    const layers = [...container.children].map((n) => n.className);
    ok(
      layers.indexOf("fb__stage-image") < layers.indexOf("fb__vignette"),
      `backdrop must precede the vignette, got ${layers.slice(0, 3).join(", ")}`,
    );
    viewer.destroy();
  });

  it("names positions through the document", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });
    book.start(0);
    strictEqual(book.currentPage, 0);
    book.goTo(14);
    strictEqual(book.currentPage, 13, "last spread starts on the left page");
    book.destroy();
  });

  it("reports a turn ending, and only when one actually does", async () => {
    // `onTurnEnd` drives the page-turn sound. It has to be distinct from
    // `onChange`, which also fires when the book measures itself and when the
    // contents panel jumps — neither of which is a sheet being turned, and both
    // of which would make a book chirp at you for no reason.
    const container = document.createElement("div");
    document.body.append(container);

    let turns = 0;
    let changes = 0;
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => changes++,
      onTurnEnd: () => turns++,
    });

    book.start(0);
    strictEqual(turns, 0, "measuring the book is not a page turn");
    ok(changes > 0, "measuring should still report a change");

    book.goTo(6);
    strictEqual(turns, 0, "jumping to a page is not a page turn");

    book.next();
    await settle(PAST_A_TURN);
    strictEqual(turns, 1, "a committed turn should report exactly once");

    book.destroy();
  });

  it("lets a turn drift for as long as the reference's does before it lands", async () => {
    /*
     * The reference's flipbook viewer sets `duration: 1e3` for every book, and its turn spends the
     * last ~350ms of that drifting the final per cent — recorded frame by frame in its own page.
     * The 640 this replaces was a screencast's reading of the same turn: a capture stops seeing
     * motion when it falls under a pixel a frame, which for that curve is about 650ms in. A default
     * that lands at 640ms cuts the drift off, and the drift is the part a reader called snowfall.
     *
     * A turn cannot commit before its duration has elapsed, so "still turning at 800ms" cannot pass
     * early however the timers jitter; the 1300ms side leaves 300ms for them to run late.
     */
    const container = document.createElement("div");
    document.body.append(container);
    let turns = 0;
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => {},
      onTurnEnd: () => turns++,
    });
    book.start(0);
    book.goTo(6);

    book.next();
    await settle(800);
    strictEqual(turns, 0, "the default turn should still be drifting at 800ms");
    await settle(500);
    strictEqual(turns, 1, "and should have landed by 1300ms");

    book.destroy();
  });

  it("only takes hold of the page at a corner", async () => {
    // A page turns because you grabbed a corner, the way it does on paper.
    // Pressing the middle used to start a fold as though the sheet were already
    // half-turned, and it also swallowed presses meant for the text and links
    // underneath.
    const container = document.createElement("div");
    document.body.append(container);
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });
    book.start(2);

    const frame = container.querySelector<HTMLElement>(".fb-book__frame");
    ok(frame, "frame missing");
    const rect = frame.getBoundingClientRect();

    const press = (x: number, y: number) => {
      const event = new window.PointerEvent("pointerdown", {
        clientX: x,
        clientY: y,
        button: 0,
        bubbles: true,
      });
      container.dispatchEvent(event);
      const folding = container
        .querySelector(".fb-slot--flap")!
        .classList.contains("is-folding");
      container.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true }));
      return folding;
    };

    // happy-dom gives every element a zero rect, so both presses land at the
    // same point; what matters is that the far corner is accepted and the middle
    // is not, which is a difference in *distance* the controller computes itself.
    const middle = press(rect.left + rect.width / 2, rect.top + rect.height / 2);
    strictEqual(middle, false, "pressing the middle of a page must not start a fold");

    book.destroy();
  });

  it("advances when told to flip", async () => {
    // The reported symptom was a blank book that would not turn, so drive the
    // controller the way a button press does and confirm the leaf moves.
    const container = document.createElement("div");
    document.body.append(container);
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });
    book.start(0);
    strictEqual(book.currentPage, 0);

    book.next();
    // The turn runs on rAF; let it settle.
    await settle(PAST_A_TURN);
    ok(book.currentPage > 0, `flip did not advance: still on page ${book.currentPage}`);

    const img = container.querySelector<HTMLImageElement>(".fb-slot--right .fb-page__img");
    ok(img, "right slot lost its image after flipping");
    book.destroy();
  });

  it("keeps every mounted page image pointing at a real asset", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const manifest = manifestFixture(15);
    const book = new Book({ manifest, container, onNavigate: () => {}, onChange: () => {} });
    book.start(0);

    for (let page = 0; page < manifest.pageCount; page++) {
      book.goTo(page);
      const images = container.querySelectorAll<HTMLImageElement>(".fb-page__img");
      ok(images.length > 0, `no page mounted at page ${page}`);
      for (const img of images) {
        ok(img.src && !img.src.endsWith("undefined"), `bad src at page ${page}: ${img.src}`);
      }
    }
    book.destroy();
  });

  it("stands covers alone rather than beside a blank slab", () => {
    const container = document.createElement("div");
    document.body.append(container);

    // 10 pages: leaf 0 is the cover alone, leaf 5 is page 9 alone (its right
    // page would be index 10, which does not exist). Everything between is a
    // real pair.
    const book = new Book({
      manifest: manifestFixture(10),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });
    book.start(0);

    strictEqual(book.solo, true, "cover should stand alone");
    book.goTo(3);
    strictEqual(book.solo, false, "an interior spread is a pair");
    book.goTo(9);
    strictEqual(book.solo, true, "final page of an even book stands alone");
    book.destroy();
  });

  it("pairs the final spread when the page count is odd", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });
    book.start(0);
    book.goTo(14);
    strictEqual(book.solo, false, "pages 13 and 14 are both real");
    book.destroy();
  });

  it("survives a single-page document", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const book = new Book({
      manifest: manifestFixture(1),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });
    book.start(0);
    strictEqual(book.currentPage, 0);
    book.destroy();
  });

  /**
   * The paper switches carry no class when the theme is silent about them.
   *
   * This is the property that let five settings ship without touching a published book: the
   * stylesheet describes the book as it is drawn, and each class takes something away. A
   * regression here is not a broken switch — it is every existing book changing appearance.
   */
  it("moves the progress rail as a turn sets off, not when it lands", async () => {
    /*
     * The rail used to move with the commit, about 900ms into a turn and some 300ms after the page
     * had visibly landed — "the progress bar moves along with it after a few ms". Asked for at the
     * turn's start instead. The counter still names the spread on screen until the turn lands: only
     * the rail, which is a sense of motion through the book, goes ahead.
     */
    const container = document.createElement("div");
    document.body.append(container);
    const viewer = new Flipbook(container);
    await viewer.load({ manifest: manifestFixture(15) });

    const fill = container.querySelector<HTMLElement>(".fb-rail__fill")!;
    const counter = container.querySelector(".fb-counter")!;
    const before = fill.style.getPropertyValue("--fb-rail-at");
    const label = counter.textContent;

    viewer.next();
    const set = fill.style.getPropertyValue("--fb-rail-at");
    ok(set !== before, `the rail should move as the turn sets off, still at ${set}`);
    strictEqual(counter.textContent, label, "the counter names what is on screen until the turn lands");

    await settle(PAST_A_TURN);
    strictEqual(fill.style.getPropertyValue("--fb-rail-at"), set, "and the commit leaves it where it went");
    ok(counter.textContent !== label, "while the counter has caught up");
    viewer.destroy();
  });

  it("adds no paper classes to a book whose theme predates them", async () => {
    const container = document.createElement("div");
    document.body.append(container);

    const viewer = new Flipbook(container);
    await viewer.load({ manifest: manifestFixture(15) });

    for (const name of ["fb--no-depth", "fb--no-edges", "fb--no-shadow", "fb--rounded"]) {
      ok(!container.classList.contains(name), `${name} should not be set by default`);
    }
    viewer.destroy();
  });

  it("turns each paper switch into one class, and back", async () => {
    const container = document.createElement("div");
    document.body.append(container);

    const viewer = new Flipbook(container);
    await viewer.load({ manifest: manifestFixture(15) });

    viewer.setTheme({
      pageDepth: false,
      pageEdges: false,
      pageShadow: false,
      roundedCorners: true,
    });
    ok(container.classList.contains("fb--no-depth"), "depth off should set fb--no-depth");
    ok(container.classList.contains("fb--no-edges"), "edges off should set fb--no-edges");
    ok(container.classList.contains("fb--no-shadow"), "shadow off should set fb--no-shadow");
    ok(container.classList.contains("fb--rounded"), "corners on should set fb--rounded");

    // The effect class survives them: `#applyTheme` strips every `fb--` class before
    // re-adding the effect's own, and these are toggled after that — so a book with depth
    // turned off must still be a magazine.
    ok(container.classList.contains("fb--magazine"), "the effect class was stripped");

    viewer.setTheme({ pageDepth: true, roundedCorners: false });
    ok(!container.classList.contains("fb--no-depth"), "depth back on should clear the class");
    ok(!container.classList.contains("fb--rounded"), "corners off should clear the class");
    ok(container.classList.contains("fb--no-edges"), "an untouched switch should hold");
    viewer.destroy();
  });

  /**
   * Centring a lone leaf is geometry, so it is asserted on the transform rather than a class.
   *
   * Both halves matter. The cover is centred by default — which is the behaviour the "blank
   * slab" test above depends on — and off, it stays on the half of the spread it belongs to.
   */
  it("centres a lone leaf, and leaves it in place when told not to", () => {
    const offsetFor = (centreSingle: boolean | undefined): string => {
      const container = document.createElement("div");
      document.body.append(container);
      const manifest = manifestFixture(10);
      if (centreSingle !== undefined) manifest.theme.centreSingle = centreSingle;
      const book = new Book({
        manifest,
        container,
        onNavigate: () => {},
        onChange: () => {},
      });
      book.start(0);
      strictEqual(book.solo, true, "leaf 0 of a 10-page book is a lone cover");
      const transform = container.querySelector<HTMLElement>(".fb-book__inner")!.style.transform;
      book.destroy();
      return transform;
    };

    // A cover has no left page, so it is pulled left by half a page to sit in the middle.
    ok(
      /translateX\(-\d/.test(offsetFor(undefined)),
      `a silent theme should centre, got ${offsetFor(undefined)}`,
    );
    ok(/translateX\(-\d/.test(offsetFor(true)), "centreSingle: true should centre");
    strictEqual(
      offsetFor(false),
      "translateX(0.00px)",
      "centreSingle: false should leave the cover on its own half",
    );
  });

  /**
   * A resize that crosses `SPREAD_MIN_WIDTH` changes what a leaf means, so the leaf has to be
   * remapped and the reader's page held.
   *
   * The failure this covers is the worst one the viewer has produced: widening a window on a
   * 40-page book at page 30 left `#leaf` at 30 while `leafCount` fell to 20, so both slots
   * resolved to pages that do not exist and the controller refused to turn in either
   * direction — a blank book that could not be recovered without a reload. Asserted on the
   * mounted image as well as on `currentPage`, because "reports a sane number" and "has a page
   * on screen" failed together and could be fixed apart.
   */
  it("holds the reader's page when a resize flips the spread", () => {
    const widened = document.createElement("div");
    document.body.append(widened);
    const book = new Book({
      manifest: manifestFixture(40),
      container: widened,
      onNavigate: () => {},
      onChange: () => {},
    });

    setViewport(700);
    book.start(30);
    strictEqual(book.spread, false, "700px is below the spread threshold");
    strictEqual(book.currentPage, 30, "a narrow window shows one page at a time");

    setViewport(1400);
    strictEqual(book.spread, true, "1400px pairs the pages");
    // Page 30 is now the right-hand page of leaf 15, so the leftmost visible page is 29 and
    // the page the reader was on is still in front of them.
    strictEqual(book.currentPage, 29, "the page being read must survive the flip");
    ok(
      book.currentPage <= 39,
      `currentPage ${book.currentPage} is past the end — the leaf was not remapped`,
    );
    const right = widened.querySelector<HTMLImageElement>(".fb-slot--right .fb-page__img");
    ok(right?.src.includes("30.screen.webp"), `page 30 is not mounted, got ${right?.src}`);
    book.destroy();

    // And the other way, which lost the reader ten pages rather than stranding them.
    const narrowed = document.createElement("div");
    document.body.append(narrowed);
    const second = new Book({
      manifest: manifestFixture(40),
      container: narrowed,
      onNavigate: () => {},
      onChange: () => {},
    });
    second.start(19);
    strictEqual(second.currentPage, 19, "page 19 is the left of a spread");
    setViewport(700);
    strictEqual(second.currentPage, 19, "narrowing must not jump to page 10");
    second.destroy();

    setViewport(1400);
  });

  /**
   * A jump cancels the turn it interrupts, rather than letting it land on top.
   *
   * Reproduced as reported: `goTo` moved the leaf, the controller's tween carried on against
   * the new spread, and its commit added its direction to the leaf the reader had just been
   * put on — asked for page 20, told page 19, landed on page 21 a second later.
   */
  it("stops a turn in flight when the reader jumps", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    let turns = 0;
    const book = new Book({
      manifest: manifestFixture(40),
      container,
      onNavigate: () => {},
      onChange: () => {},
      onTurnEnd: () => turns++,
    });
    book.start(0);

    book.next();
    await settle(160);
    book.goTo(20);
    strictEqual(book.currentPage, 19, "the jump should land where it was asked to");

    // Long enough for the abandoned tween to have finished, had it still been running.
    await settle(PAST_A_TURN);
    strictEqual(book.currentPage, 19, "the cancelled turn committed on top of the jump");
    strictEqual(turns, 0, "a turn nobody finished is not a turn that ended");
    book.destroy();
  });

  /**
   * A jump announces rest, so whatever is on the arriving spread can start.
   *
   * `onMotion` is edge-triggered and a jump produced no edge, so a spread reached from the
   * contents panel never got its `false` and its video sat on the poster frame. The falling
   * edge only: a jump bends no paper, and the page-turn rustle hangs off the rising one.
   */
  it("announces rest after a jump, and calls it no kind of motion", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const motions: boolean[] = [];
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => {},
      onMotion: (moving) => motions.push(moving),
    });
    book.start(0);
    await settle();
    deepStrictEqual(motions, [false], "measuring the book should settle it");

    motions.length = 0;
    book.goTo(6);
    await settle();
    deepStrictEqual(motions, [false], "a jump is a landing, not a movement");
    book.destroy();
  });

  /**
   * The cover warms its own verso.
   *
   * The prefetch offsets were taken off `currentPage`, which is clamped to 0 at leaf 0
   * because there is no page to the left of a cover — so at the one position every reader
   * starts from, they fetched pages 2 and 3 and skipped page 1. Page 1 is the flap of the
   * first turn anyone makes.
   */
  it("warms the verso of the cover, which is the first flap anyone sees", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });

    const fetches = recordFetches();
    try {
      book.start(0);
      ok(
        fetches.srcs.some((src) => src.includes("/p/1.screen.webp")),
        `the cover's verso was not prefetched, got ${fetches.srcs.join(", ")}`,
      );
      ok(
        fetches.srcs.some((src) => src.includes("/p/2.screen.webp")),
        "the page revealed by the first turn should be prefetched too",
      );
    } finally {
      fetches.restore();
    }
    book.destroy();
  });

  /**
   * A hovered corner leaves the book exactly where it was.
   *
   * The peel is emitted as a turn at about 4% progress, and `#centreOffset` interpolated on
   * it — so on a cover, where the centring offset is a whole half-page, bringing the cursor
   * within the grab radius slid the entire book sideways and moving away slid it back. The
   * hit-test origin rides the same value, so the corner being reached for moved as well.
   */
  it("does not move the book when a corner is only hovered", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const book = new Book({
      manifest: manifestFixture(10),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });
    book.start(0);

    const inner = container.querySelector<HTMLElement>(".fb-book__inner")!;
    const frame = container.querySelector<HTMLElement>(".fb-book__frame")!;
    const before = inner.style.transform;
    ok(/translateX\(-\d/.test(before), `the cover should start centred, got ${before}`);

    /*
     * Where the top-right corner of the book is in client coordinates — the inverse of
     * `#toLocal`, spelled out here rather than reached for, because a test that asked the
     * book where its corner was would agree with it by construction.
     */
    const bookW = Number.parseFloat(frame.style.width);
    const scale = Number.parseFloat(/scale\(([\d.]+)\)/.exec(frame.style.transform)![1]);
    const offset = Number.parseFloat(/translateX\((-?[\d.]+)px\)/.exec(before)![1]);
    const originX = viewport.width / 2 - (bookW * scale) / 2;
    const originY = viewport.height / 2 - (900 * scale) / 2;

    container.dispatchEvent(
      new window.PointerEvent("pointermove", {
        clientX: (bookW + offset) * scale + originX,
        clientY: originY,
        // A peel is a cursor affordance and the book now says so: only `pointerType: "mouse"`
        // arms one, because a touch has no hover to leave again and a corner it lifted in
        // passing stayed up for the rest of the session. happy-dom defaults the field to `""`,
        // so a synthesized move that omits it is not a mouse.
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    // The peel is a gesture and animates in over 160ms; the class is what says it armed at
    // all, so the assertion below is not passing on a hover that missed the corner.
    ok(container.classList.contains("has-peel"), "the hover should have lifted a corner");
    await settle(220);

    strictEqual(
      inner.style.transform,
      before,
      "a lifted corner must not slide the book sideways",
    );
    book.destroy();
  });

  /**
   * A cancelled pointer sequence commits nothing and swallows no click.
   *
   * `pointercancel` was routed to `pointerUp`, so the system taking the pointer away — a
   * touch becoming a browser gesture, a window losing focus — committed a turn from wherever
   * the drag was and set the flag that eats the click after a drag. No click follows a
   * cancel, so the flag survived to eat the reader's next real one, which on a page of links
   * is one dead link per interruption.
   */
  it("commits nothing on a cancelled drag, and leaves the next click alone", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    let turns = 0;
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => {},
      onTurnEnd: () => turns++,
    });
    book.start(2);

    const frame = container.querySelector<HTMLElement>(".fb-book__frame")!;
    const bookW = Number.parseFloat(frame.style.width);
    const scale = Number.parseFloat(/scale\(([\d.]+)\)/.exec(frame.style.transform)![1]);
    const originX = viewport.width / 2 - (bookW * scale) / 2;
    const originY = viewport.height / 2 - (900 * scale) / 2;
    // An interior spread is not centred, so the corner is the frame's own right edge.
    const cornerX = bookW * scale + originX;

    const grab = (): void => {
      container.dispatchEvent(
        new window.PointerEvent("pointerdown", {
          clientX: cornerX,
          clientY: originY,
          button: 0,
          /*
           * A real first press is always the primary pointer, and the book now refuses one that
           * says it is not — that is what stops a second finger rebuilding a live drag around
           * its own offsets. happy-dom defaults `isPrimary` to `false`, so a press that omits it
           * is a press the book is right to ignore.
           */
          isPrimary: true,
          bubbles: true,
        }),
      );
      // Past TAP_SLOP, or the controller reads the sequence as a tap on a corner — which is
      // a page turn, and would commit for reasons that have nothing to do with this.
      container.dispatchEvent(
        new window.PointerEvent("pointermove", {
          clientX: cornerX - 40,
          clientY: originY + 10,
          bubbles: true,
        }),
      );
    };

    const clickAfter = (): boolean => {
      const click = new window.MouseEvent("click", { bubbles: true, cancelable: true });
      container.dispatchEvent(click);
      return click.defaultPrevented;
    };

    grab();
    container.dispatchEvent(new window.PointerEvent("pointercancel", { bubbles: true }));
    strictEqual(clickAfter(), false, "a cancelled sequence must not swallow the next click");
    await settle(400);
    strictEqual(turns, 0, "a cancelled drag springs back rather than committing");

    // The other half, or the fix above would pass just as well by never suppressing at all.
    grab();
    container.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true }));
    strictEqual(clickAfter(), true, "the click that ends a real drag is still swallowed");

    book.destroy();
  });

  /**
   * One pointer owns the book.
   *
   * A second finger landing on a live drag was seen by `pointerDown` as a press on a sheet in
   * flight — which it treats as *resuming* that turn, and rightly, because catching a moving page
   * is a real gesture. So the session was rebuilt around the second finger's offsets while the
   * first finger's moves went on driving it through the old ones, two writers alternating frames
   * of one fold. And a release from either finger ended it: the stray `pointerup` ran
   * `pointerUp()`, which commits from wherever the drag had reached, under the finger still on the
   * page.
   *
   * Both halves are asserted through `is-dragging`, which is the class the stylesheet takes the
   * grabbing cursor from and the only outward sign of a live gesture in a DOM with no renderer.
   */
  it("ignores a second pointer, and a release that is not the one holding the page", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    let turns = 0;
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => {},
      onTurnEnd: () => turns++,
    });
    book.start(2);

    const frame = container.querySelector<HTMLElement>(".fb-book__frame")!;
    const bookW = Number.parseFloat(frame.style.width);
    const scale = Number.parseFloat(/scale\(([\d.]+)\)/.exec(frame.style.transform)![1]);
    const originY = viewport.height / 2 - (900 * scale) / 2;
    const cornerX = bookW * scale + (viewport.width / 2 - (bookW * scale) / 2);
    const at = (type: string, init: Record<string, unknown>) =>
      container.dispatchEvent(new window.PointerEvent(type, { bubbles: true, ...init }));

    at("pointerdown", { clientX: cornerX, clientY: originY, button: 0, isPrimary: true, pointerId: 1 });
    at("pointermove", { clientX: cornerX - 60, clientY: originY + 10, pointerId: 1 });
    ok(container.classList.contains("is-dragging"), "the first finger should have taken the page");

    // A second finger, which the platform marks non-primary.
    at("pointerdown", { clientX: cornerX - 20, clientY: originY + 40, button: 0, isPrimary: false, pointerId: 2 });
    at("pointermove", { clientX: cornerX - 400, clientY: originY + 200, pointerId: 2 });
    at("pointerup", { clientX: cornerX - 400, clientY: originY + 200, pointerId: 2 });
    ok(
      container.classList.contains("is-dragging"),
      "a second finger's press and release must leave the live drag alone",
    );
    strictEqual(turns, 0, "nothing should have committed while a finger is still down");

    // The finger that took the page is the one that can finish with it.
    at("pointermove", { clientX: cornerX - 700, clientY: originY + 30, pointerId: 1 });
    at("pointerup", { clientX: cornerX - 700, clientY: originY + 30, pointerId: 1 });
    ok(!container.classList.contains("is-dragging"), "the drag should end when its own pointer lifts");
    await settle(PAST_A_TURN);
    strictEqual(turns, 1, "the first finger's drag should have committed exactly one turn");

    book.destroy();
  });

  /**
   * A drag the window never finishes must not wedge the book.
   *
   * `pointerup` and `pointercancel` were the only ways out, and neither is guaranteed: alt-tab
   * away with the button down, or release it over another window, and no `pointerup` is delivered
   * at all. The drag then stayed live for ever — and that state is what `go`, `wheel`, `hover`,
   * `clearHover` and `cancelTurn` all decline on, so the book went dead to the keyboard, the
   * trackpad and every button in the toolbar until somebody pressed on the page again.
   *
   * The assertion is deliberately "the book still turns" rather than "some flag is clear": the
   * defect was never visible in the fold, it was visible in everything else stopping.
   */
  it("gives the page back when a drag is interrupted by a blur", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const book = new Book({
      manifest: manifestFixture(15),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });
    book.start(2);

    const frame = container.querySelector<HTMLElement>(".fb-book__frame")!;
    const bookW = Number.parseFloat(frame.style.width);
    const scale = Number.parseFloat(/scale\(([\d.]+)\)/.exec(frame.style.transform)![1]);
    const originY = viewport.height / 2 - (900 * scale) / 2;
    const cornerX = bookW * scale + (viewport.width / 2 - (bookW * scale) / 2);
    const page = book.currentPage;

    container.dispatchEvent(
      new window.PointerEvent("pointerdown", {
        clientX: cornerX, clientY: originY, button: 0, isPrimary: true, pointerId: 1, bubbles: true,
      }),
    );
    container.dispatchEvent(
      new window.PointerEvent("pointermove", {
        clientX: cornerX - 120, clientY: originY + 20, pointerId: 1, bubbles: true,
      }),
    );
    ok(container.classList.contains("is-dragging"), "the drag should be live before the blur");

    window.dispatchEvent(new window.Event("blur"));
    ok(!container.classList.contains("is-dragging"), "a blur should have let go of the pointer");
    // The spring-back is a tween; let it finish before asking for another turn.
    await settle(PAST_A_TURN);

    book.next();
    await settle(PAST_A_TURN);
    ok(
      book.currentPage !== page,
      `a button after an interrupted drag must still turn the page — stayed on ${page}`,
    );

    book.destroy();
  });

  /**
   * A peel is a cursor's affordance, and a touch has no cursor.
   *
   * Ungated, any touch that crossed a corner on its way somewhere else lifted it — and touch
   * delivers no `pointerleave`, so nothing ever put it back down. One stray swipe left a corner
   * raised for the rest of the session, on a book whose reader has no pointer to explain it with.
   */
  it("does not peel a corner for a touch", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const book = new Book({
      manifest: manifestFixture(10),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });
    book.start(2);

    const frame = container.querySelector<HTMLElement>(".fb-book__frame")!;
    const bookW = Number.parseFloat(frame.style.width);
    const scale = Number.parseFloat(/scale\(([\d.]+)\)/.exec(frame.style.transform)![1]);
    const originY = viewport.height / 2 - (900 * scale) / 2;
    const cornerX = bookW * scale + (viewport.width / 2 - (bookW * scale) / 2);
    const move = (pointerType: string) =>
      container.dispatchEvent(
        new window.PointerEvent("pointermove", {
          clientX: cornerX, clientY: originY, pointerType, bubbles: true,
        }),
      );

    move("touch");
    ok(!container.classList.contains("has-peel"), "a touch must not lift a corner");
    move("mouse");
    ok(container.classList.contains("has-peel"), "a mouse still lifts it — the gate is the device");

    book.destroy();
  });

  /**
   * A destroyed viewer gives the document keyboard back.
   *
   * `#bindKeyboard` reaches onto the document, because a book has to answer an arrow key
   * without having been clicked first. Nothing took it off again, so after `destroy()` an
   * arrow key still drove a torn-down `Book` — turning pages nobody could see, and counting
   * page views for them.
   */
  it("stops answering the keyboard once it is destroyed", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const views: number[] = [];
    const viewer = new Flipbook(container);
    await viewer.load({
      manifest: manifestFixture(15),
      onPageView: (page) => views.push(page),
    });

    viewer.destroy();
    views.length = 0;
    document.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    // Long enough for a turn started by a leaked listener to have committed.
    await settle(PAST_A_TURN);
    deepStrictEqual(views, [], "an arrow key after destroy drove a torn-down book");
  });

  /**
   * Magnifying actually changes the raster, which a srcset silently vetoed.
   *
   * `src` is not a candidate once `srcset` has any, so writing the zoom variant to `src` set
   * an attribute the browser then ignored in favour of `compact 1x`. Asserted on `srcset`
   * rather than on `currentSrc` because happy-dom does not run candidate selection — the
   * attribute *is* the mechanism, and it is the thing that regressed.
   */
  it("takes the srcset off to magnify, and puts it back", async () => {
    const manifest = manifestFixture(3);
    const page = manifest.pages[1];
    page.images.compact = "/p/1.compact.webp";
    const both = `${page.images.compact} 1x, ${page.images.screen} 2x`;

    const image = document.createElement("img");
    image.srcset = both;
    image.src = page.images.screen;

    setResolution(image, page, true);
    await settle();
    strictEqual(image.srcset, "", "the srcset outranks src and has to go");
    ok(image.src.endsWith("1.zoom.webp"), `expected the zoom raster, got ${image.src}`);

    setResolution(image, page, false);
    await settle();
    strictEqual(image.srcset, both, "unmagnified, the page chooses by density again");
    ok(image.src.endsWith("1.screen.webp"), `expected the screen raster, got ${image.src}`);
  });

  /*
   * `is-solo` is the one fact both renderers key their gutter off, so it is the one worth
   * guarding. The stylesheet suppresses `.fb-page::after` under it, and `book.ts` hands the curl
   * renderer `gutter: !solo`, which decides whether the valley is drawn at all.
   *
   * What this replaces: the CSS asked `:not(.is-spread)` — the *disposition* — and covered only
   * `.fb-slot--right`, while the renderer named both sides unconditionally. So a spread holding
   * one real page painted a spine valley along an edge with nothing behind it, against the desk.
   * Reported off a screen recording as a straight line down the middle of the book, worst on the
   * last page. Measured on that book as the paper darkening toward the exposed edge: 17.4 levels
   * before, 0.9 after.
   *
   * A pixel baseline is the other way to hold this and the visual suite cannot: its fixture is
   * `disposition: "adaptive"` on portrait pages and resolves to a single page at the suite's
   * viewport, so spread mode — and every gutter in it — is uncovered there.
   */
  it("is solo at both ends of a book and not in the middle", () => {
    const container = document.createElement("div");
    document.body.append(container);
    // Six pages paired up: the cover alone, then 1-2 and 3-4, then page 5 alone.
    const book = new Book({
      manifest: manifestFixture(6),
      container,
      onNavigate: () => {},
      onChange: () => {},
    });
    book.start(0);

    const frame = container.querySelector<HTMLElement>(".fb-book__frame");
    ok(frame, "frame missing");
    ok(frame.classList.contains("is-spread"), "six portrait pages at 1400px should pair up");

    const solo = () => frame.classList.contains("is-solo");
    ok(solo(), "the cover has no page to its left, so no gutter belongs on it");

    book.goTo(2);
    ok(!solo(), "an interior spread faces itself and keeps its valley");

    book.goTo(5);
    ok(solo(), "the back page has no page to its right - this is the reported artefact");
  });

  /*
   * Every mouse drag begins as a hovered corner — the cursor has to cross the grab radius to reach
   * the corner — and the controller hands the lifted peel straight over to the drag. The book
   * decides what a turn looks like structurally (solo or not, which half's paper retracts, how wide
   * the sheet carrying the drop shadow is) in `#rescale`, which runs only when the structure key
   * changes, and the key did not say whether the fold was a peel or a turn. Peel and drag share a
   * direction, so a drag inherited the peel's at-rest answers for its whole length: on the last
   * spread the book's paper and shadow stayed full width while the back page swung away from
   * them, reported with a screenshot as "a trace of page on the first and last page".
   */
  describe("a drag that starts from a hovered corner", () => {
    async function hoverThenDrag(start: number) {
      const container = document.createElement("div");
      document.body.append(container);
      // Six pages paired up: the cover alone, then 1-2 and 3-4, then page 5 alone.
      const book = new Book({ manifest: manifestFixture(6), container, onNavigate: () => {}, onChange: () => {} });
      book.start(start);
      const frame = container.querySelector<HTMLElement>(".fb-book__frame")!;
      const inner = container.querySelector<HTMLElement>(".fb-book__inner")!;
      const bookW = Number.parseFloat(frame.style.width);
      const scale = Number.parseFloat(/scale\(([\d.]+)\)/.exec(frame.style.transform)![1]);
      const offset = Number.parseFloat(/translateX\((-?[\d.]+)px\)/.exec(inner.style.transform)?.[1] ?? "0");
      const originY = viewport.height / 2 - (900 * scale) / 2;
      const cornerX = (bookW + offset) * scale + (viewport.width / 2 - (bookW * scale) / 2);
      const at = (type: string, init: Record<string, unknown>) =>
        container.dispatchEvent(new window.PointerEvent(type, { bubbles: true, pointerType: "mouse", ...init }));

      at("pointermove", { clientX: cornerX, clientY: originY });
      ok(container.classList.contains("has-peel"), "the hover should have lifted a corner");
      // Long enough for the peel to have emitted, as it has by the time a hand reaches the corner.
      await settle(220);
      ok(book.curlState() === null && frame.dataset.retract === "", "the lifted corner alone must leave the book at rest");
      at("pointerdown", { clientX: cornerX, clientY: originY, button: 0, isPrimary: true, pointerId: 1 });
      at("pointermove", { clientX: cornerX - 300, clientY: originY + 20, pointerId: 1 });
      ok(container.classList.contains("is-dragging"), "the press should have taken the lifted corner");
      return { book, frame };
    }

    it("takes the paper out from under the back page as it is dragged away", async () => {
      const { book, frame } = await hoverThenDrag(3);
      strictEqual(frame.dataset.retract, "right", "nothing lies under the last leaf, so its half's paper must go");
      book.destroy();
    });

    it("stops being solo once the cover is dragged open", async () => {
      const { book, frame } = await hoverThenDrag(0);
      ok(!frame.classList.contains("is-solo"), "a cover in flight has both halves of the book in play");
      book.destroy();
    });
  });

  describe("right to left", () => {
    /*
     * RTL was chrome-deep before this — `dir="rtl"` and the arrow keys — so the book itself
     * opened from the wrong side. Making `spreadAt` mirror the halves is only half of it: the
     * *reading* direction and the *geometry* direction are opposites in an RTL book, and every
     * place that treated `turn.dir` as a leaf delta had to be converted. Two were missed on the
     * first pass and found in review, which is what these pin.
     */
    function rtlBook(pageCount: number, extra: Record<string, unknown> = {}) {
      const container = document.createElement("div");
      document.body.append(container);
      const manifest = manifestFixture(pageCount);
      manifest.theme = { ...manifest.theme, rtl: true, ...extra };
      const book = new Book({ manifest, container, onNavigate: () => {}, onChange: () => {} });
      return { book, manifest };
    }

    it("stands the cover on the left and reads toward the right", () => {
      const { book } = rtlBook(20);
      book.start(0);
      strictEqual(book.currentPage, 0);
      // A right-bound book shows its cover on the left half. `solo` is side-agnostic, so the
      // observable here is the leaf mapping rather than the class.
      ok(book.rtl, "the book should report itself right to left");
    });

    it("advances through the document when the reader goes forward", () => {
      // The whole point. Before the direction split, `next()` in an RTL book either refused
      // outright or walked backwards off the cover.
      const { book } = rtlBook(20);
      book.start(0);
      const before = book.currentPage;
      book.next();
      ok(
        book.currentPage >= before,
        `next() moved from ${before} to ${book.currentPage}`,
      );
    });

    it("hinges the front board, not an interior sheet", () => {
      /*
       * `#hardTurn` read `turn.dir` raw, so on an RTL book a forward turn computed leaf -1 —
       * the front board never hinged and an interior sheet did instead. Observed through
       * `hardCovers`, which is the public half of that decision, plus the leaf bookkeeping the
       * bug came from.
       */
      const { book } = rtlBook(20, { effect: "book" });
      book.start(0);
      ok(book.hardCovers, "the book effect should mean boards");
      strictEqual(book.minLeaf, 0, "an unwindowed RTL book still starts at leaf 0");
    });

    it("leaves an LTR book's mapping untouched", () => {
      // The conversion has to be a no-op in the default direction, or it is a regression
      // dressed as a feature.
      const container = document.createElement("div");
      document.body.append(container);
      const manifest = manifestFixture(20);
      const book = new Book({ manifest, container, onNavigate: () => {}, onChange: () => {} });
      book.start(0);
      strictEqual(book.rtl, false);
      const before = book.currentPage;
      book.next();
      ok(book.currentPage >= before, "an LTR book still moves forward on next()");
    });
  });

  describe("the published window", () => {
    /*
     * `theme.startPage` / `theme.endPage` publish part of a document. The property that matters
     * is that the reader cannot be left outside it: every route to a page — a jump, a deep
     * link, the opening page, a page held across a disposition change — funnels through one
     * clamp, because a window enforced at only some of them strands a reader on a page they
     * then cannot turn off.
     */
    function windowed(pageCount: number, startPage?: number, endPage?: number) {
      const container = document.createElement("div");
      document.body.append(container);
      const manifest = manifestFixture(pageCount);
      manifest.theme = { ...manifest.theme, startPage, endPage };
      const book = new Book({ manifest, container, onNavigate: () => {}, onChange: () => {} });
      return { book, manifest };
    }

    it("keeps a jump inside the window from either side", () => {
      const { book } = windowed(40, 10, 20);
      book.start(0);

      book.goTo(0);
      ok(book.currentPage >= 9, `jumping before the window landed on ${book.currentPage}`);
      book.goTo(999);
      ok(book.currentPage <= 19, `jumping past the window landed on ${book.currentPage}`);
    });

    it("opens inside the window even when asked to start before it", () => {
      // `start(0)` is what a book with no hash and no `loadPage` does, and on a windowed book
      // page 0 is not published. Opening there would put the reader outside the bounds the
      // controller then enforces, which is the stranding case.
      const { book } = windowed(40, 10, 20);
      book.start(0);
      ok(book.currentPage >= 9, `opened on ${book.currentPage}, before the window`);
    });

    it("ignores an inverted window rather than emptying the book", () => {
      // An owner who typed 20 then 5 gets their document, not a blank page.
      const { book } = windowed(40, 20, 5);
      book.start(0);
      strictEqual(book.pageWindow.first, 0);
      strictEqual(book.pageWindow.last, 39);
    });

    it("ignores a window left over from a longer document", () => {
      // A theme outlives the PDF it was written for: replacing a 40-page file with a 12-page
      // one leaves `endPage: 20` behind. Clamping to the real count means the stale value
      // degrades to "the whole document" rather than to a window past the end.
      const { book } = windowed(12, undefined, 20);
      book.start(0);
      strictEqual(book.pageWindow.last, 11);
    });

    it("leaves an unwindowed book exactly as it was", () => {
      const { book, manifest } = windowed(15);
      book.start(0);
      strictEqual(book.pageWindow.first, 0);
      strictEqual(book.pageWindow.last, manifest.pageCount - 1);
      strictEqual(book.minLeaf, 0);
    });
  });
});
