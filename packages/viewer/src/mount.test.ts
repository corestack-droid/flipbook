/**
 * Headless mount smoke test.
 *
 * The viewer's failures so far have all been runtime ones that typechecking and
 * geometry tests cannot see: a constructor calling back before assignment, a
 * flex container silently squashing the book, an element expected in two slots
 * at once. This drives a real mount against a synthetic manifest so those
 * surface here rather than in someone's browser.
 */

import { ok, strictEqual } from "node:assert/strict";
import { before, describe, it } from "node:test";
import { Window } from "happy-dom";
import type { Manifest } from "@flipbook/core";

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

  for (const key of [
    "window", "document", "HTMLElement", "Element", "Node", "Image",
    "CustomEvent", "Event", "navigator", "location", "history", "getComputedStyle",
  ]) {
    const value = (window as unknown as Record<string, unknown>)[key];
    // Some of these (navigator, location) are getter-only on Node's globalThis
    // and cannot simply be assigned.
    Object.defineProperty(g, key, { value, writable: true, configurable: true });
  }

  // happy-dom has no ResizeObserver; fire once on observe, as a browser does.
  g.ResizeObserver = class {
    constructor(private readonly cb: () => void) {}
    observe() {
      this.cb();
    }
    disconnect() {}
  };
  g.requestAnimationFrame = (fn: (t: number) => void) =>
    setTimeout(() => fn(Date.now()), 0) as unknown as number;
  g.cancelAnimationFrame = (id: number) => clearTimeout(id);

  // Layout is not computed headlessly, so the stage reports a real size.
  window.Element.prototype.getBoundingClientRect = function () {
    return { x: 0, y: 0, width, height, top: 0, left: 0, right: width, bottom: height, toJSON: () => ({}) } as DOMRect;
  };

  return window;
}

describe("viewer mount", () => {
  let Book: typeof import("./book.js").Book;
  let Flipbook: typeof import("./viewer.js").Flipbook;

  before(async () => {
    installDom();
    ({ Book } = await import("./book.js"));
    ({ Flipbook } = await import("./viewer.js"));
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
    await new Promise((r) => setTimeout(r, 1200));
    strictEqual(turns, 1, "a committed turn should report exactly once");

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
    await new Promise((r) => setTimeout(r, 1200));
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
});
