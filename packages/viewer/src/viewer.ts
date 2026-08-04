import {
  backgroundById,
  PLAIN_STAGE,
  DEFAULT_CONTROLS,
  paletteVars,
  TYPE_PAIRS,
  type Manifest,
  type Page,
  type TocEntry,
} from "@flipbook/core";
import { Book } from "./book.js";
import {
  clearZoomCanvas,
  ensureZoomCanvas,
  fillTextLayer,
  pauseOverlays,
  playOverlays,
  setResolution,
} from "./pages.js";
import { VectorZoom } from "./zoom.js";
import { TextSource } from "./search.js";
import { PageSound } from "./sound.js";
import { button, el, icon } from "./ui.js";

export interface FlipbookOptions {
  manifestUrl?: string;
  manifest?: Manifest;
  /** 1-based, matching what the reader sees. Overrides the URL hash. */
  startPage?: number;
  /** Track page views. Fired once per page reached. */
  onPageView?: (page: number) => void;
  /**
   * `full` for a hosted page; `minimal` for an iframe.
   *
   * Inside someone else's layout the book is a guest, and a title bar plus a
   * pager eats the space it was given. Minimal floats the controls over the
   * book and fades them out while reading.
   */
  chrome?: "full" | "minimal";
}

type Panel = "thumbnails" | "toc" | "search" | null;

/**
 * Zoom levels, as multiples of the fitted size.
 *
 * A stepped zoom rather than a toggle: one press to read the body text, another
 * to read a footnote, a third returns to the page. Relative to the fit, so each
 * step means the same thing on a phone and on a 27-inch display.
 */
const ZOOM_STEPS = [1, 1.6, 2.4] as const;

export class Flipbook {
  #manifest!: Manifest;
  #book!: Book;
  #text!: TextSource;
  #vector!: VectorZoom;
  #root: HTMLElement;
  #stage!: HTMLElement;
  #panel: Panel = null;
  #panelEl!: HTMLElement;
  #indicator!: HTMLElement;
  #railFill!: HTMLElement;
  #hint!: HTMLElement;
  #zoomed = false;
  #zoomStep = 0;
  #zoomWork: ReturnType<typeof setTimeout> | undefined;
  #minimal = false;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #seen = new Set<number>();
  #onPageView?: (page: number) => void;
  #sound: PageSound | null = null;
  /** The book's soundtrack, built only if it has one. Never autoplays. */
  #audio: HTMLAudioElement | null = null;

  constructor(root: HTMLElement) {
    this.#root = root;
  }

  async load(options: FlipbookOptions): Promise<void> {
    this.#manifest = options.manifest ?? (await fetchManifest(options.manifestUrl!));
    // Backfill any control added to the contract after this book was published.
    // Without it a new flag reads as `undefined` on every existing manifest and
    // the feature is silently off for everything already in the world — which
    // is exactly how `controls.print` shipped invisible.
    this.#manifest.theme.controls = {
      ...DEFAULT_CONTROLS,
      ...this.#manifest.theme.controls,
    };
    this.#onPageView = options.onPageView;
    this.#text = new TextSource(this.#manifest);
    this.#vector = new VectorZoom(this.#manifest);

    const theme = this.#manifest.theme;
    this.#root.classList.add("fb");
    this.#minimal = options.chrome === "minimal";
    this.#root.classList.toggle("fb--minimal", this.#minimal);
    this.#applyTheme(theme);
    if (theme.rtl) this.#root.dir = "rtl";

    this.#stage = el("div", "fb-stage");
    this.#panelEl = el("aside", "fb-panel");
    this.#panelEl.hidden = true;

    const book = el("div", "fb-book");
    this.#stage.append(book);

    this.#root.replaceChildren(
      this.#buildHeader(),
      el("div", "fb-body"),
      this.#buildToolbar(),
    );
    this.#root.querySelector(".fb-body")!.append(this.#panelEl, this.#stage);

    const start = clamp(
      (options.startPage ?? pageFromHash() ?? 1) - 1,
      0,
      this.#manifest.pageCount - 1,
    );

    // `controls.sound` has been in the contract since it was written and
    // nothing read it. A flag nobody honours is worse than no flag.
    if (this.#manifest.theme.controls.sound) this.#sound = new PageSound();

    this.#book = new Book({
      manifest: this.#manifest,
      container: book,
      onNavigate: (index) => this.goTo(index),
      onChange: () => this.#onFlip(),
      /**
       * Overlay playback follows the fold.
       *
       * Everything stops the moment a page starts moving and only what is on the
       * settled spread starts again. Two reasons, and the second is the one that
       * is easy to miss: a video left running on a page nobody is looking at is
       * audible from the wrong place, and a `<video>` cannot be clipped by
       * `clip-path` the way a page image is — so a video mid-fold would render
       * square, straight through the crease.
       */
      onMotion: (moving) => {
        if (moving) pauseOverlays(this.#root);
        else this.#resumeOverlays();
      },
      onTurnEnd: () => this.#sound?.play(),
      onZoomGesture: (factor, ms) => this.#zoomTo(factor, ms),
    });
    // Only now is `#book` assigned, so it is safe for the book to call back.
    this.#book.start(start);

    this.#bindKeyboard();
    if (this.#minimal) this.#bindIdleChrome();
    window.addEventListener("hashchange", () => {
      const page = pageFromHash();
      if (page) this.goTo(page - 1);
    });

    // Text is not needed to render, but selection and screen-reader output are
    // wrong without it — so fetch it right after first paint, never before.
    if (this.#text.available) {
      void this.#text.load().then((pages) => {
        if (!pages) return;
        // Pages are built lazily into four slots, so fill whatever exists now
        // and let newly-built pages pick text up as they mount.
        for (const layer of this.#root.querySelectorAll<HTMLElement>(
          ".fb-page__text",
        )) {
          const index = Number(
            (layer.closest(".fb-page") as HTMLElement | null)?.dataset.index,
          );
          if (Number.isFinite(index)) fillTextLayer(layer, pages[index] ?? []);
        }
      });
    }
  }

  goTo(index: number): void {
    this.#book.goTo(clamp(index, 0, this.#manifest.pageCount - 1));
  }

  next(): void {
    this.#book.next();
  }

  prev(): void {
    this.#book.prev();
  }

  /**
   * Re-theme in place.
   *
   * Palette and type are custom properties on the root, so changing them costs
   * one style recalculation and no re-render — which is what makes a design
   * panel feel like adjusting the book rather than rebuilding it.
   */
  setTheme(theme: Partial<Manifest["theme"]>): void {
    const before = this.#manifest.theme;
    this.#manifest.theme = { ...before, ...theme };
    this.#applyTheme(this.#manifest.theme);

    // Most of a theme is paint, and paint needs no layout. These two decide how many
    // pages are on screen at once, so the book has to be measured again — without this
    // the setting appeared to do nothing until the window was resized.
    if (
      this.#manifest.theme.disposition !== before.disposition ||
      this.#manifest.theme.effect !== before.effect
    ) {
      this.#book.relayout();
    }
  }

  get theme(): Manifest["theme"] {
    return this.#manifest.theme;
  }

  /**
   * Replace one page's overlays in place.
   *
   * The same purpose `setTheme` serves: the editor changes something and the book
   * shows it without being remounted. Before this, placing an overlay meant
   * reloading the page to see it, which is unusable for dragging one around.
   *
   * The manifest held in memory is updated as well as the DOM, so a later turn
   * back to this page rebuilds it correctly rather than from a stale copy.
   */
  setOverlays(page: number, overlays: Manifest["pages"][number]["overlays"]): void {
    const target = this.#manifest.pages[page];
    if (!target) return;
    if (overlays && overlays.length > 0) target.overlays = overlays;
    else delete target.overlays;
    this.#book.invalidatePage(page);
  }

  destroy(): void {
    // Deferred zoom work reaches into the DOM this is about to empty.
    clearTimeout(this.#zoomWork);
    // An <audio> not in the document keeps playing quite happily, so a book that
    // was torn down would go on making noise with nothing on screen.
    if (this.#audio) {
      this.#audio.pause();
      this.#audio.src = "";
      this.#audio = null;
    }
    this.#book?.destroy();
    this.#vector?.destroy();
    this.#sound?.destroy();
    this.#root.replaceChildren();
  }

  // — internals —————————————————————————————————————————————

  /**
   * Start playback on the pages actually being read.
   *
   * Only the two flat slots, never the flap or the under-page. Those hold the
   * sheet in flight and the one behind it — playing them would start a video on a
   * page that is mid-air or hidden, which is audible before it is visible.
   */
  #resumeOverlays(): void {
    for (const slot of this.#root.querySelectorAll<HTMLElement>(
      ".fb-slot--left, .fb-slot--right",
    )) {
      playOverlays(slot);
    }
  }

  /**
   * Paint the palette and type pairing onto the root as custom properties.
   *
   * Everything downstream reads these and nothing hard-codes a colour, so a
   * re-theme is one attribute change with no reflow of the stylesheet.
   */
  #applyTheme(theme: Manifest["theme"]): void {
    const vars = paletteVars(theme.palette ?? "paper", theme.accent);
    for (const [key, value] of Object.entries(vars)) {
      this.#root.style.setProperty(key, value);
    }

    // The effect's *paper* treatment is CSS — `.fb--album`'s softer corners,
    // `.fb--notebook`'s stitched spine — and nothing was ever putting that class
    // on the root. Both selectors had matched nothing since they were written,
    // so two of the eight effects were visually identical to `magazine`.
    //
    // Derived by prefix rather than from a list, so adding an effect needs no
    // second place to register it. `fb--minimal` is chrome, not an effect.
    const effect = theme.effect ?? "magazine";
    for (const name of [...this.#root.classList]) {
      if (name.startsWith("fb--") && name !== "fb--minimal") {
        this.#root.classList.remove(name);
      }
    }
    this.#root.classList.add(`fb--${effect}`);

    /*
     * The stage's own picture, if it has one. An upload wins over a preset: choosing a
     * file is a more specific act than picking from a list, and a book that somehow
     * carries both should show the thing its owner supplied.
     *
     * `none` rather than an empty string when there is neither — an empty value would
     * make the whole shorthand invalid and take the palette's background down with it.
     */
    /*
     * No choice at all now means plain white, not the palette's dark room.
     *
     * `PLAIN_STAGE` rather than `?? "none"`: falling through to the palette left a near-black
     * stage under the word "None", which is not what it says. The dark room remains a click
     * away as Studio.
     */
    const preset = theme.backgroundUrl ? null : (backgroundById(theme.backgroundPreset) ?? PLAIN_STAGE);
    this.#root.style.setProperty(
      "--fb-stage-image",
      theme.backgroundUrl ? `url("${encodeURI(theme.backgroundUrl)}")` : preset!.css,
    );
    // A pale stage needs a firmer shadow under the book or the paper dissolves into it.
    this.#root.classList.toggle("fb--light-stage", preset?.light === true);

    // Books published before palettes carried an explicit background colour.
    // It named the surface the book sits on, which is now the stage.
    if (theme.backgroundColor && !theme.palette) {
      this.#root.style.setProperty("--fb-stage", `#${theme.backgroundColor}`);
      this.#root.style.setProperty("--fb-glow", `#${theme.backgroundColor}`);
    }

    const pair = TYPE_PAIRS[theme.typePair ?? "garamond"] ?? TYPE_PAIRS.garamond;
    this.#root.style.setProperty("--fb-display", pair.display);
    this.#root.style.setProperty("--fb-ui", pair.ui);
    this.#root.style.setProperty(
      "--fb-ts",
      String(clamp(theme.typeScale ?? 1, 0.8, 1.3)),
    );
  }

  /**
   * Top bar: identity on the left, panel chips on the right.
   *
   * Chips rather than icons, because letterspaced small caps read as considered
   * typography where a row of glyphs reads as a toolbar.
   */
  #buildHeader(): HTMLElement {
    const header = el("header", "fb-header");
    const { logoUrl, controls } = this.#manifest.theme;

    const brand = el("div", "fb-brand");
    if (logoUrl) {
      brand.append(el("img", "fb-logo", { src: logoUrl, alt: "" }));
    }

    const titles = el("div", "fb-titles");
    if (this.#manifest.title) {
      titles.append(el("h1", "fb-title", { textContent: this.#manifest.title }));
    }
    titles.append(
      el("p", "fb-subtitle", {
        textContent: this.#manifest.subtitle ?? `${this.#manifest.pageCount} pages`,
      }),
    );
    brand.append(titles);

    const chips = el("div", "fb-chips");
    if (controls.thumbnails) {
      chips.append(this.#chip("Pages", "thumbnails"));
    }
    if (controls.toc && this.#manifest.toc.length > 0) {
      chips.append(this.#chip("Contents", "toc"));
    }
    if (controls.search && this.#text.available) {
      chips.append(this.#chip("Search", "search"));
    }

    header.append(brand, chips);
    return header;
  }

  #chip(label: string, panel: Exclude<Panel, null>): HTMLButtonElement {
    const chip = el("button", "fb-chip", { type: "button", textContent: label });
    chip.dataset.panel = panel;
    chip.addEventListener("click", () => this.#toggle(panel));
    return chip;
  }

  /**
   * Pager: one floating glass bar — tools, navigation, share — with the
   * progress rail along its bottom edge and the hint beneath it.
   *
   * The rail is the only element that reports position continuously, so it
   * carries the sense of depth through a long document that a page counter
   * alone never gives.
   *
   * The bar floats rather than sitting in a band because a band costs the same
   * ~60px of book on every screen whether or not anyone is looking at it.
   */
  #buildToolbar(): HTMLElement {
    const pager = el("nav", "fb-pager");
    pager.setAttribute("aria-label", "Flipbook controls");
    const c = this.#manifest.theme.controls;

    const bar = el("div", "fb-pager__bar");

    const rail = el("div", "fb-rail");
    this.#railFill = el("div", "fb-rail__fill");
    rail.append(this.#railFill);

    const row = el("div", "fb-pager__row");

    const tools = el("div", "fb-tools");
    if (c.zoom !== false) {
      const zoom = button("zoomIn", "Zoom in", () => this.#toggleZoom());
      zoom.dataset.zoom = "";
      tools.append(zoom);
    }
    if (c.fullscreen) {
      tools.append(button("fullscreen", "Fullscreen", () => this.#toggleFullscreen()));
    }
    if (this.#manifest.theme.audioUrl) tools.append(this.#buildAudio());

    const nav = el("div", "fb-nav");
    // Arrows carry the meaning at this size; "← Prev" spent 40px saying it
    // twice, and only the glyph survives the mobile bar anyway.
    if (c.firstLast) {
      nav.append(
        this.#jump("first", "First page", () => this.goTo(0)),
      );
    }
    if (c.prevNext) {
      const prev = el("button", "fb-step", { type: "button", textContent: "←" });
      prev.title = "Previous page";
      prev.setAttribute("aria-label", "Previous page");
      prev.addEventListener("click", () => this.prev());
      nav.append(prev);
    }

    this.#indicator = el("button", "fb-counter", { type: "button" });
    this.#indicator.title = "Jump to page";
    this.#indicator.addEventListener("click", () => this.#promptForPage());
    nav.append(this.#indicator);

    if (c.prevNext) {
      const next = el("button", "fb-step", { type: "button", textContent: "→" });
      next.title = "Next page";
      next.setAttribute("aria-label", "Next page");
      next.addEventListener("click", () => this.next());
      nav.append(next);
    }
    if (c.firstLast) {
      nav.append(
        this.#jump("last", "Last page", () => this.goTo(this.#manifest.pageCount - 1)),
      );
    }

    const share = el("div", "fb-tools fb-tools--end");
    if (c.share) share.append(button("share", "Share", () => void this.#share()));
    if (c.print) share.append(button("print", "Print", () => this.#print()));
    if (c.download && this.#manifest.pdfUrl) {
      const link = el("a", "fb-btn", {
        href: this.#manifest.pdfUrl,
        title: "Download PDF",
        download: "",
      });
      link.setAttribute("aria-label", "Download PDF");
      link.append(icon("download"));
      share.append(link);
    }

    row.append(tools, nav, share);
    bar.append(row, rail);
    pager.append(bar);

    this.#hint = el("p", "fb-hint", {
      textContent: "Drag a corner · or swipe two fingers",
    });
    pager.append(this.#hint);

    return pager;
  }

  /**
   * Counter copy that names where you are rather than just numbering it.
   * `Cover` · `pp. 04–05` · `Page 07 / 40`.
   */
  #counterText(page: number, spread: boolean): string {
    const total = this.#manifest.pageCount;
    const pad = (n: number) => String(n).padStart(2, "0");

    if (page === 0) return "Cover";
    if (page === total - 1) return "Back";
    if (spread) return `pp. ${pad(page + 1)}–${pad(Math.min(page + 2, total))}`;
    return `Page ${pad(page + 1)} / ${total}`;
  }

  /**
   * Print the rendered pages, one per sheet.
   *
   * Not the source PDF. Handing the browser a PDF to print is really a download
   * with extra steps, and `controls.print` exists precisely so a book can be
   * printable without the source being available — the pages are the artefact
   * we own.
   *
   * The book itself only ever has four page slots in the DOM (see `book.ts`),
   * so the full set is built here, used, and thrown away. That is fine for a
   * deliberate one-off action and would not be fine per frame.
   */
  #print(): void {
    const sheets = el("div", "fb-print");
    for (const page of this.#manifest.pages) {
      const wrap = el("div", "fb-print__page");
      wrap.append(
        el("img", "", { src: page.images.screen, alt: `Page ${page.index + 1}` }),
      );
      sheets.append(wrap);
    }
    this.#root.append(sheets);

    const done = () => {
      sheets.remove();
      window.removeEventListener("afterprint", done);
    };
    window.addEventListener("afterprint", done);

    // Give the browser a frame to lay the images out; printing before decode
    // yields blank sheets.
    const images = [...sheets.querySelectorAll("img")];
    void Promise.all(
      images.map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise((resolve) => {
              img.addEventListener("load", resolve, { once: true });
              img.addEventListener("error", resolve, { once: true });
            }),
      ),
    ).then(() => {
      window.print();
      // Safari never fires `afterprint`; clean up regardless.
      setTimeout(done, 1000);
    });
  }

  #onFlip(): void {
    const page = this.#book.currentPage;
    const total = this.#manifest.pageCount;
    const spread = this.#book.spread && page > 0 && page < total - 1;

    this.#indicator.textContent = this.#counterText(page, spread);
    this.#railFill.style.width = `${
      total > 1 ? Math.round((page / (total - 1)) * 100) : 100
    }%`;
    // The hint has served its purpose once the reader turns a page.
    if (page > 0) this.#hint.classList.add("is-spent");

    if (location.hash !== `#page=${page + 1}`) {
      history.replaceState(null, "", `#page=${page + 1}`);
    }

    // One event per page, not per flip — flipping back and forth over the same
    // spread would otherwise inflate the numbers.
    if (!this.#seen.has(page)) {
      this.#seen.add(page);
      this.#onPageView?.(page);
    }

    this.#root
      .querySelectorAll(".fb-thumb.is-current")
      .forEach((n) => n.classList.remove("is-current"));
    this.#root
      .querySelector(`.fb-thumb[data-index="${page}"]`)
      ?.classList.add("is-current");
  }

  #toggle(panel: Exclude<Panel, null>): void {
    const syncChips = () => {
      for (const chip of this.#root.querySelectorAll<HTMLElement>(".fb-chip")) {
        chip.classList.toggle("is-active", chip.dataset.panel === this.#panel);
      }
    };

    if (this.#panel === panel) {
      this.#panel = null;
      this.#panelEl.hidden = true;
      this.#root.classList.remove("has-panel");
      syncChips();
      return;
    }

    this.#panel = panel;
    syncChips();
    this.#panelEl.hidden = false;
    this.#root.classList.add("has-panel");
    this.#panelEl.replaceChildren(
      this.#panelHeader(panel),
      panel === "thumbnails"
        ? this.#thumbnails()
        : panel === "toc"
          ? this.#tocList()
          : this.#searchPanel(),
    );
  }

  #panelHeader(panel: Exclude<Panel, null>): HTMLElement {
    const head = el("div", "fb-panel__head");
    const labels = { thumbnails: "Pages", toc: "Contents", search: "Search" };
    head.append(el("h2", "", { textContent: labels[panel] }));
    head.append(button("close", "Close panel", () => this.#toggle(panel)));
    return head;
  }

  #thumbnails(): HTMLElement {
    const list = el("div", "fb-thumbs");
    for (const page of this.#manifest.pages) {
      const item = el("button", "fb-thumb", { type: "button" });
      item.dataset.index = String(page.index);
      item.append(
        el("img", "", {
          src: page.images.thumb,
          alt: "",
          loading: "lazy",
          draggable: false,
        }),
        el("span", "", { textContent: String(page.index + 1) }),
      );
      item.addEventListener("click", () => this.goTo(page.index));
      list.append(item);
    }
    return list;
  }

  #tocList(): HTMLElement {
    const list = el("div", "fb-toc");
    const render = (entries: TocEntry[], depth: number) => {
      for (const entry of entries) {
        const item = el("button", "fb-toc__item", { type: "button" });
        item.style.paddingInlineStart = `${12 + depth * 16}px`;
        item.append(
          el("span", "fb-toc__title", { textContent: entry.title }),
          el("span", "fb-toc__page", { textContent: String(entry.page + 1) }),
        );
        item.addEventListener("click", () => this.goTo(entry.page));
        list.append(item);
        if (entry.children) render(entry.children, depth + 1);
      }
    };
    render(this.#manifest.toc, 0);
    return list;
  }

  #searchPanel(): HTMLElement {
    const wrap = el("div", "fb-search");
    const input = el("input", "fb-search__input", {
      type: "search",
      placeholder: "Search this document…",
    });
    const results = el("div", "fb-search__results");
    wrap.append(input, results);

    let token = 0;
    const run = async () => {
      const mine = ++token;
      const query = input.value;
      if (query.trim().length < 2) {
        results.replaceChildren();
        return;
      }
      results.replaceChildren(el("p", "fb-search__note", { textContent: "Searching…" }));
      const hits = await this.#text.search(query);
      // A slower earlier query must not overwrite a newer one's results.
      if (mine !== token) return;

      if (hits.length === 0) {
        results.replaceChildren(
          el("p", "fb-search__note", { textContent: "No matches." }),
        );
        return;
      }
      results.replaceChildren(
        ...hits.map((hit) => {
          const item = el("button", "fb-search__hit", { type: "button" });
          item.append(
            el("span", "fb-search__page", { textContent: `Page ${hit.page + 1}` }),
            el("span", "fb-search__excerpt", { textContent: hit.excerpt }),
          );
          item.addEventListener("click", () => this.goTo(hit.page));
          return item;
        }),
      );
    };

    input.addEventListener("input", debounce(run, 200));
    queueMicrotask(() => input.focus());
    return wrap;
  }

  /** Magnification factor applied on top of the rendered page size. */
  static readonly ZOOM_SCALE = 2.5;

  /** The toolbar button: advance one level, wrapping back to the fitted page. */
  #toggleZoom(): void {
    this.#zoomStep = (this.#zoomStep + 1) % ZOOM_STEPS.length;
    this.#zoomTo(ZOOM_STEPS[this.#zoomStep]);
  }

  /**
   * Magnify to an arbitrary factor.
   *
   * The one path the button and both gestures go through, so `is-zoomed`, the
   * vector render and the button's own icon cannot disagree with the scale. A
   * pinch lands between steps, so the step index is snapped to whatever level is
   * nearest — otherwise the next press would jump somewhere unrelated to where
   * the fingers left off.
   */
  #zoomTo(factor: number, ms = 260): void {
    const to = clamp(factor, 1, ZOOM_STEPS[ZOOM_STEPS.length - 1]);
    const wasZoomed = this.#zoomed;
    this.#zoomed = to > 1.001;
    this.#zoomStep = ZOOM_STEPS.reduce(
      (best, step, i) =>
        Math.abs(step - to) < Math.abs(ZOOM_STEPS[best] - to) ? i : best,
      0,
    );

    this.#root.classList.toggle("is-zoomed", this.#zoomed);
    this.#book.setZoom(to, ms);
    this.#markZoomButton();

    // The vector render is per page and expensive, so it happens on entering and
    // leaving magnification — not on every step between.
    if (this.#zoomed === wasZoomed) return;

    // And after the motion, not during it.
    //
    // PDF.js rasterises on the main thread, which cost one dropped frame at the
    // start of the first zoom. Nothing is waiting on it: the page on screen is
    // already the right size, just a scaled raster, and the vector layer is a
    // sharpness upgrade that fades in over the top. Motion first.
    clearTimeout(this.#zoomWork);
    this.#zoomWork = setTimeout(() => {
      for (const element of this.#root.querySelectorAll<HTMLElement>(".fb-page")) {
        const page = this.#manifest.pages[Number(element.dataset.index)];
        if (!page) continue;

        if (!this.#zoomed) {
          clearZoomCanvas(element);
          const image = element.querySelector<HTMLImageElement>(".fb-page__img");
          if (image) setResolution(image, page, false);
          continue;
        }

        void this.#zoomPage(element, page);
      }
    }, ms);
  }

  /**
   * The soundtrack, and the button that starts it.
   *
   * `preload="none"` so a book with a five-minute track costs nothing to open —
   * the bytes are fetched when somebody asks for them and not before. Looped,
   * because a soundtrack that stops halfway through a read is worse than none.
   */
  /**
   * A jump to one end of the book.
   *
   * Its own class rather than `fb-step`, which carries the arrows' typographic sizing
   * for a text glyph — these are icons, and reusing that class left them a third too
   * small beside the arrows they sit next to.
   */
  #jump(name: "first" | "last", label: string, go: () => void): HTMLElement {
    const element = el("button", "fb-step fb-step--end", { type: "button", title: label });
    element.setAttribute("aria-label", label);
    element.append(icon(name));
    element.addEventListener("click", go);
    return element;
  }

  #buildAudio(): HTMLElement {
    const url = this.#manifest.theme.audioUrl!;
    const audio = new Audio(url);
    audio.loop = true;
    audio.preload = "none";
    this.#audio = audio;

    const toggle = button("soundOn", "Play the soundtrack", () => {
      if (audio.paused) void audio.play().catch(() => {});
      else audio.pause();
    });

    // Driven by the element's own events rather than by the click, so the button
    // still tells the truth if playback fails or is stopped by the browser.
    const sync = () => {
      const playing = !audio.paused;
      toggle.replaceChildren(icon(playing ? "soundOff" : "soundOn"));
      const label = playing ? "Mute the soundtrack" : "Play the soundtrack";
      toggle.title = label;
      toggle.setAttribute("aria-label", label);
      toggle.classList.toggle("is-on", playing);
    };
    audio.addEventListener("play", sync);
    audio.addEventListener("pause", sync);

    return toggle;
  }

  /**
   * Say what the next press will do.
   *
   * One button cycling through levels is only honest if it tells you when the
   * next press takes you back out.
   */
  #markZoomButton(): void {
    const button = this.#root.querySelector<HTMLButtonElement>(".fb-btn[data-zoom]");
    if (!button) return;
    const last = this.#zoomStep === ZOOM_STEPS.length - 1;
    const label = last ? "Zoom out" : "Zoom in";
    // A pinch calls this on every wheel event; rebuilding the same SVG dozens of
    // times a second is work with nothing to show for it.
    if (button.title === label) return;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.replaceChildren(icon(last ? "zoomOut" : "zoomIn"));
  }

  /**
   * Bring one page up to zoom resolution.
   *
   * Vector first; the raster path only runs for books published without their
   * source, so a reader never ends up staring at an upscaled image when the
   * real thing is available.
   */
  async #zoomPage(element: HTMLElement, page: Page): Promise<void> {
    if (this.#vector.available) {
      const canvas = ensureZoomCanvas(element);
      const rendered = await this.#vector.render(
        page,
        canvas,
        Flipbook.ZOOM_SCALE,
      );
      if (rendered) {
        element.classList.add("is-vector");
        return;
      }
      // Vector failed — drop the empty canvas rather than cover the page.
      clearZoomCanvas(element);
    }

    const image = element.querySelector<HTMLImageElement>(".fb-page__img");
    if (image) setResolution(image, page, true);
  }

  async #toggleFullscreen(): Promise<void> {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await this.#root.requestFullscreen?.().catch(() => {});
    }
  }

  async #share(): Promise<void> {
    const url = location.href;
    const data = { title: this.#manifest.title ?? "Flipbook", url };
    if (navigator.share) {
      await navigator.share(data).catch(() => {});
      return;
    }
    await navigator.clipboard?.writeText(url).catch(() => {});
  }

  #promptForPage(): void {
    const answer = prompt(`Go to page (1–${this.#manifest.pageCount})`);
    const page = Number(answer);
    if (Number.isFinite(page) && page >= 1) this.goTo(page - 1);
  }

  /**
   * Fade the floating controls out while reading, back in on any input.
   *
   * Only in an embed: on a hosted page the chrome has its own space and hiding
   * it would be a magic trick. Over the book it is furniture, and furniture
   * should get out of the way.
   */
  #bindIdleChrome(): void {
    const wake = () => {
      this.#root.classList.remove("is-idle");
      if (this.#idleTimer) clearTimeout(this.#idleTimer);
      this.#idleTimer = setTimeout(() => {
        // Never hide the controls out from under a pointer that is resting on
        // them, or the button vanishes as you reach for it.
        if (!this.#root.querySelector(".fb-pager:hover, .fb-chips:hover")) {
          this.#root.classList.add("is-idle");
        }
      }, 2600);
    };

    for (const event of ["pointermove", "pointerdown", "keydown", "wheel"] as const) {
      this.#root.addEventListener(event, wake, { passive: true });
    }
    wake();
  }

  #bindKeyboard(): void {
    this.#root.tabIndex = 0;
    document.addEventListener("keydown", (event) => {
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;

      const rtl = this.#manifest.theme.rtl;
      switch (event.key) {
        case "ArrowRight":
          rtl ? this.prev() : this.next();
          break;
        case "ArrowLeft":
          rtl ? this.next() : this.prev();
          break;
        case "PageDown":
          this.next();
          break;
        case "PageUp":
          this.prev();
          break;
        case "Home":
          this.goTo(0);
          break;
        case "End":
          this.goTo(this.#manifest.pageCount - 1);
          break;
        case "f":
          void this.#toggleFullscreen();
          break;
        case "/":
          if (this.#text.available) {
            event.preventDefault();
            this.#toggle("search");
          }
          break;
        case "Escape":
          if (this.#panel) this.#toggle(this.#panel);
          break;
        default:
          return;
      }
      event.preventDefault();
    });
  }
}

async function fetchManifest(url: string): Promise<Manifest> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load flipbook (${response.status})`);
  return (await response.json()) as Manifest;
}

function pageFromHash(): number | null {
  const match = /[#&]page=(\d+)/.exec(location.hash);
  return match ? Number(match[1]) : null;
}

const clamp = (n: number, min: number, max: number) =>
  Math.min(Math.max(n, min), max);

function debounce<T extends (...args: never[]) => void>(fn: T, ms: number): T {
  let timer: ReturnType<typeof setTimeout>;
  return ((...args: never[]) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  }) as T;
}
