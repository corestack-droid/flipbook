import {
  backgroundById,
  PLAIN_STAGE,
  DEFAULT_CONTROLS,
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

type Panel = "thumbnails" | "toc" | "search" | "bookmarks" | null;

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
  /** The rail itself, when it is a control rather than a readout. */
  #rail: HTMLElement | null = null;
  /** Page index under the finger mid-scrub, or null when nobody is scrubbing. */
  #scrub: number | null = null;
  /**
   * Pages this reader has marked, ascending. Theirs alone — see `#readMarks`.
   *
   * Held in memory as well as in storage because the mark button reads it on every flip, and
   * a `localStorage` read per turn is a synchronous main-thread hit inside the one frame the
   * book lands on.
   */
  #marks: number[] = [];
  /** The mark/unmark button, so a flip can restate what it would do. */
  #markBtn: HTMLButtonElement | null = null;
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
  /**
   * Every listener this viewer put somewhere it does not own, so `destroy` can take them off.
   *
   * `document` and `window` outlive any book, which is what made this worth collecting rather
   * than remembering. A destroyed viewer kept a `keydown` handler on the document and a
   * `hashchange` handler on the window, and both closed over `this` — so after `destroy()`
   * emptied the root, an arrow key still ran `this.#book.next()` against a torn-down `Book`,
   * driving a controller whose rAF loop had been cancelled and painting into slots that were
   * no longer in the tree. On a page that mounts a second book, every key press went to both.
   *
   * A list rather than a field per listener because the failure mode is forgetting one, and a
   * list makes adding a listener and forgetting to remove it the same edit.
   */
  readonly #detach: Array<() => void> = [];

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
    if (theme.rtl) this.#root.dir = "rtl";

    this.#stage = el("div", "fb-stage");
    this.#panelEl = el("aside", "fb-panel");
    this.#panelEl.hidden = true;

    const book = el("div", "fb-book");
    this.#stage.append(book);

    // Before the toolbar is built, so the mark button is created in the right state rather
    // than correcting itself on the first flip.
    if (this.#manifest.theme.controls.bookmarks) this.#marks = this.#readMarks();

    this.#root.replaceChildren(
      this.#buildHeader(),
      el("div", "fb-body"),
      this.#buildToolbar(),
    );
    this.#root.querySelector(".fb-body")!.append(this.#panelEl, this.#stage);

    /*
     * After the children exist, not before.
     *
     * The background is painted on an element now, and `replaceChildren` above would have
     * thrown it away — the theme was applied first, then the tree was replaced, and the
     * backdrop silently vanished. Custom properties survive that because they live on the
     * root; a child does not.
     */
    this.#applyTheme(theme);
    this.#placeLogo();

    /*
     * Where the book opens: an explicit option, then the URL, then the book's own default.
     *
     * That order matters. `#page=` is in the link somebody shared, so it names a page on
     * purpose and has to beat `theme.loadPage`, which is only the owner saying where a
     * reader arriving with no opinion should start.
     */
    const start = clamp(
      (options.startPage ?? pageFromHash() ?? theme.loadPage ?? 1) - 1,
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
       * The rail goes ahead of the page; everything else waits for it to land.
       *
       * It moved with `onChange`, at the commit — about 900ms into a turn and ~300ms after the
       * page had visibly landed, reported as the bar moving "after a few ms". It is the reader's
       * sense of travelling through the book, so it now sets off with the turn, and its own 420ms
       * ease carries it there alongside the page. The counter, the address and the thumbnails
       * still name the spread on screen until it is replaced. Not while a finger is on the rail.
       */
      onHeading: (page) => {
        if (this.#scrub === null) this.#setRail(page);
      },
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
        /*
         * The rustle belongs to the movement, not to the arrival.
         *
         * It used to play from `onTurnEnd`, which runs inside the commit — so the
         * sound arrived when the sheet had already landed and read as a completion
         * chime rather than as paper. Paper is loudest while it is bending.
         *
         * `onMotion` is the right edge for it: it fires once when the book starts
         * moving, whatever started it, and it deliberately excludes a hover peel —
         * so a cursor drifting near the corner does not make a noise.
         */
        if (moving) this.#sound?.play();
      },
      onZoomGesture: (factor, ms) => this.#zoomTo(factor, ms),
    });
    // Only now is `#book` assigned, so it is safe for the book to call back.
    this.#book.start(start);

    this.#bindKeyboard();
    if (this.#minimal) this.#bindIdleChrome();
    // A hash jump lands in `Book.goTo`, which cancels whatever turn was in flight before it
    // moves the leaf — so following a `#page=` link mid-turn no longer commits the old turn
    // on top of the new position. See the note there.
    const onHashChange = () => {
      const page = pageFromHash();
      if (page) this.goTo(page - 1);
    };
    window.addEventListener("hashchange", onHashChange);
    this.#detach.push(() => window.removeEventListener("hashchange", onHashChange));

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

    // Most of a theme is paint, and paint needs no layout. These decide how many pages are
    // on screen at once, or where one of them sits, so the book has to be measured again —
    // without this the setting appeared to do nothing until the window was resized.
    //
    // `centreSingle` is here rather than with the four paper switches for exactly that
    // reason: the other four are paint, and this one moves the sheet.
    if (
      this.#manifest.theme.disposition !== before.disposition ||
      this.#manifest.theme.effect !== before.effect ||
      this.#manifest.theme.centreSingle !== before.centreSingle ||
      /*
       * And the gutter, because half of that switch lives in the canvas.
       *
       * `.fb--no-gutter` takes away `.fb-page::after`, which is the resting gutter for the
       * non-fold effects — but under `is-canvas` nothing paints that pseudo-element anyway,
       * and the valley a fold book shows comes from the shader's own term via
       * `CurlFaces.gutter`. So on the effects where it matters most the stylesheet half is
       * invisible, and without a repaint the old gutter stayed until some unrelated frame
       * redrew the book. The two halves are kept in lockstep on purpose — see `light.ts` —
       * and that has to include when they change.
       */
      this.#manifest.theme.centreGutter !== before.centreGutter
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

  /**
   * Diagnostics for `scripts/visual.mjs`: what the 3D curl last drew, or null if the flat
   * fold is in charge. See `Book.curlState`.
   */
  curlState(): ReturnType<Book["curlState"]> {
    return this.#book?.curlState() ?? null;
  }

  destroy(): void {
    // Deferred zoom work reaches into the DOM this is about to empty.
    clearTimeout(this.#zoomWork);
    // The idle-chrome timer does too, and it is armed by every pointer move in an embed —
    // so there is almost always one pending. Left running it fired up to 2.6 seconds later
    // and put `is-idle` back on a root somebody else may have taken over by then.
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    // The keyboard, the hash and the idle wake-ups, none of which live on the root — see
    // the note on `#detach`.
    for (const off of this.#detach.splice(0)) off();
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
   * Paint the type pairing and the background onto the root as custom properties.
   *
   * Everything downstream reads these and nothing hard-codes a colour, so a re-theme is one
   * attribute change with no reflow of the stylesheet.
   *
   * The palette is no longer among them. Six named palettes swapped ten tokens each, which
   * gave every book a different chrome and gave the person editing one two colour systems to
   * reason about — the palette and, separately, the background. The chrome is now one fixed
   * set of tokens defined in the stylesheet, and the only colour decision is the background.
   * `theme.palette` and `theme.accent` are still on the type because stored themes carry
   * them; nothing reads them.
   */
  #applyTheme(theme: Manifest["theme"]): void {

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
     * The paper switches, as root classes — and named for the absence, not the presence.
     *
     * `fb--no-depth` rather than `fb--depth` so the stylesheet goes on describing the book
     * it draws by default and each of these is one rule that takes something away. The
     * alternative puts the normal appearance behind a class that every book has to carry,
     * and a manifest written before the setting existed carries none of them.
     *
     * Read as `!== false` for the same reason: absent means the book as it was.
     *
     * These must be toggled after the loop above, which strips every `fb--` class off the
     * root before re-adding the effect's own.
     */
    this.#root.classList.toggle("fb--no-depth", theme.pageDepth === false);
    this.#root.classList.toggle("fb--no-edges", theme.pageEdges === false);
    this.#root.classList.toggle("fb--no-shadow", theme.pageShadow === false);
    this.#root.classList.toggle("fb--rounded", theme.roundedCorners === true);
    this.#root.classList.toggle("fb--no-gutter", theme.centreGutter === false);
    /*
     * The control bar's three axes, as root classes.
     *
     * Positive names here rather than the paper switches' negative ones, because these are
     * choices between alternatives rather than things taken away — there is no "default" bar
     * a `fb--no-` class could subtract from, and `fb--bar-md` / `fb--bar-bottom` /
     * `fb--bar-regular` are exactly what an absent setting means.
     */
    this.#root.classList.add(`fb--bar-${theme.controlsSize ?? "md"}`);
    this.#root.classList.add(`fb--bar-${theme.controlsPlacement ?? "bottom"}`);
    this.#root.classList.add(`fb--bar-${theme.controlsWeight ?? "regular"}`);
    this.#root.classList.toggle("fb--binding", theme.pageBinding === true);

    this.#applyBackground(theme);

    const pair = TYPE_PAIRS[theme.typePair ?? "garamond"] ?? TYPE_PAIRS.garamond;
    this.#root.style.setProperty("--fb-display", pair.display);
    this.#root.style.setProperty("--fb-ui", pair.ui);
    this.#root.style.setProperty(
      "--fb-ts",
      String(clamp(theme.typeScale ?? 1, 0.8, 1.3)),
    );
  }

  /**
   * The stage behind the book: a picture, a colour, or a built-in treatment.
   *
   * One setting with three possible sources rather than three settings that can contradict
   * each other. A picture wins over a colour, a colour over a treatment, and with none of
   * them the stage is plain white — the editor makes them mutually exclusive, so the order
   * only decides what a theme carrying two should do.
   *
   * Size, position, opacity and blur apply to a picture and nothing else. A colour has no
   * position to argue about, and blurring a CSS gradient produces a slightly different
   * gradient at some expense.
   */
  #applyBackground(theme: Manifest["theme"]): void {
    const root = this.#root;
    const set = (name: string, value: string) => root.style.setProperty(name, value);

    /*
     * The layer the picture is painted on, created once and kept.
     *
     * First child, so it sits under the vignette and everything else. It has to be an element
     * rather than a background layer because opacity and blur are element properties — on the
     * root they would fade and blur the book and the chrome along with the backdrop.
     */
    let layer = root.querySelector<HTMLElement>(".fb__stage-image");
    if (!layer) {
      layer = el("div", "fb__stage-image");
      layer.setAttribute("aria-hidden", "true");
      // The vignette goes over the backdrop, so it is a sibling that comes after it. Paint
      // order here is DOM order, both being `z-index: 0`.
      const vignette = el("div", "fb__vignette");
      vignette.setAttribute("aria-hidden", "true");
      root.prepend(layer, vignette);
    }
    const blur = clamp(theme.backgroundBlur ?? 0, 0, 40);
    layer.dataset.blur = String(Math.round(blur));

    if (theme.backgroundUrl) {
      set("--fb-stage-image", `url("${encodeURI(theme.backgroundUrl)}")`);
      // `stretch` is the one that distorts, and it is offered because people ask for it.
      const size = theme.backgroundSize ?? "cover";
      set(
        "--fb-stage-size",
        size === "tile" ? "auto" : size === "stretch" ? "100% 100%" : size,
      );
      set("--fb-stage-repeat", size === "tile" ? "repeat" : "no-repeat");
      set("--fb-stage-position", theme.backgroundPosition ?? "center");
      set("--fb-stage-opacity", String(clamp(theme.backgroundOpacity ?? 1, 0, 1)));
      set("--fb-stage-blur", `${blur}px`);
      // The colour behind a partly transparent or blurred picture. Blur samples beyond the
      // edges, so without something solid under it the stage shows through pale and uneven.
      set("--fb-stage", theme.backgroundColor ?? "#ffffff");
      root.classList.toggle("fb--light-stage", true);
      return;
    }

    // No picture: nothing to size, position, fade or blur.
    set("--fb-stage-opacity", "1");
    set("--fb-stage-blur", "0px");
    set("--fb-stage-size", "cover");
    set("--fb-stage-repeat", "no-repeat");
    set("--fb-stage-position", "center");

    if (theme.backgroundColor) {
      const colour = theme.backgroundColor.startsWith("#")
        ? theme.backgroundColor
        // Pre-existing themes stored it without the hash.
        : `#${theme.backgroundColor}`;
      set("--fb-stage-image", "none");
      set("--fb-stage", colour);
      // The pool of light is part of the dark-room look and fights a chosen colour, which
      // should be the colour that was chosen.
      set("--fb-glow", "transparent");
      root.classList.toggle("fb--light-stage", isLight(colour));
      return;
    }

    const preset = backgroundById(theme.backgroundPreset) ?? PLAIN_STAGE;
    set("--fb-stage-image", preset.css);
    root.classList.toggle("fb--light-stage", preset.light);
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
    // Only the header placement puts the logo here. The four corners float it over the
    // stage instead, which `#placeLogo` does after the stage exists.
    if (logoUrl && (this.#manifest.theme.logoPlacement ?? "brand") === "brand") {
      brand.append(this.#logoNode(logoUrl));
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
    if (controls.bookmarks) {
      chips.append(this.#chip("Marks", "bookmarks"));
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
    if (c.slider !== false) this.#makeRailScrubbable(rail);

    const row = el("div", "fb-pager__row");

    const tools = el("div", "fb-tools");
    if (c.zoom !== false) {
      const zoom = button("zoomIn", "Zoom in", () => this.#toggleZoom());
      zoom.dataset.zoom = "";
      tools.append(zoom);
    }
    if (c.bookmarks) {
      this.#markBtn = button("bookmark", "Mark this page", () => this.#toggleMark());
      this.#markBtn.dataset.mark = "";
      tools.append(this.#markBtn);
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

  /**
   * The logo, wrapped in a link if it has somewhere to go.
   *
   * `alt` is empty when the logo is decoration beside a title that already names the
   * publisher, and the owner's own text when it is a link — an unlabelled link is a stop a
   * screen reader announces as nothing, and `npm run a11y` asserts every stop is named.
   */
  #logoNode(logoUrl: string): HTMLElement {
    const theme = this.#manifest.theme;
    const img = el("img", "fb-logo", { src: logoUrl, alt: "" });
    if (!isLinkable(theme.logoLink)) return img;
    const link = el("a", "fb-logo__link", {
      href: theme.logoLink!,
      target: "_blank",
      rel: "noopener noreferrer",
    });
    link.setAttribute("aria-label", this.#manifest.title ?? "Publisher");
    link.append(img);
    return link;
  }

  /**
   * Float the logo over the stage, for every placement but `brand`.
   *
   * On the stage rather than in the header because that is the point of the setting: an
   * embedded book shows no header, so a logo in it is a logo nobody sees. Width is a
   * fraction of the stage so it holds its proportion from a phone to a wall display, which
   * a pixel width does not.
   */
  #placeLogo(): void {
    const theme = this.#manifest.theme;
    const place = theme.logoPlacement ?? "brand";
    if (!theme.logoUrl || place === "brand") return;
    const mark = el("div", `fb-mark fb-mark--${place}`);
    mark.style.width = `${clamp(theme.logoWidth ?? 0.14, 0.04, 0.4) * 100}%`;
    mark.append(this.#logoNode(theme.logoUrl));
    this.#stage.append(mark);
  }

  /*
   * — reader bookmarks —
   *
   * A reader's own marks, kept in their browser and nowhere else. Not the author's contents
   * list, which is `theme`/`manifest.toc` and arrives with the document: these are private,
   * per-browser, and never leave the machine — so there is nothing here for the owner's
   * analytics to see and nothing that needs a consent line.
   *
   * The consequence is worth stating plainly rather than discovering: marks do not follow a
   * reader to another device, and clearing site data loses them. That is the correct trade
   * for a feature that would otherwise need an account to hold three page numbers.
   */

  /** Where one book's marks live. Scoped by id, so two books on a page cannot collide. */
  get #markKey(): string {
    return `flipbook:marks:${this.#manifest.id}`;
  }

  /**
   * Read the marks back.
   *
   * Every access is guarded. `localStorage` is not merely empty in a private window — the
   * accessor itself throws when a browser is set to block site data, and an exception here
   * would take the whole mount down over a page number.
   */
  #readMarks(): number[] {
    try {
      const raw = localStorage.getItem(this.#markKey);
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const last = this.#manifest.pageCount - 1;
      // Bounded against the current document: a mark on page 50 of a file since replaced by
      // a 12-page one is a jump to nowhere.
      return [...new Set(parsed.filter((n): n is number => Number.isInteger(n) && n >= 0 && n <= last))].sort(
        (a, b) => a - b,
      );
    } catch {
      return [];
    }
  }

  #writeMarks(marks: number[]): void {
    this.#marks = marks;
    try {
      localStorage.setItem(this.#markKey, JSON.stringify(marks));
    } catch {
      // Storage refused or is full. The marks still work for this session, which is a better
      // outcome than a thrown error, and there is nothing useful to tell the reader.
    }
  }

  /** Mark or unmark the page the reader is on. */
  #toggleMark(): void {
    const page = this.#book.currentPage;
    const marks = this.#marks.includes(page)
      ? this.#marks.filter((p) => p !== page)
      : [...this.#marks, page].sort((a, b) => a - b);
    this.#writeMarks(marks);
    this.#syncMark();
    // The panel is a snapshot, so it has to be rebuilt while it is the one on screen.
    if (this.#panel === "bookmarks") this.#showPanel("bookmarks");
  }

  /**
   * Restate what the button would do.
   *
   * The same control both marks and unmarks, so its label has to say which — an unlabelled
   * toggle is the control readers press twice to find out.
   */
  #syncMark(): void {
    if (!this.#markBtn) return;
    const marked = this.#marks.includes(this.#book.currentPage);
    this.#markBtn.classList.toggle("is-on", marked);
    this.#markBtn.setAttribute("aria-pressed", marked ? "true" : "false");
    const label = marked ? "Remove this mark" : "Mark this page";
    this.#markBtn.setAttribute("aria-label", label);
    this.#markBtn.title = label;
  }

  #bookmarkList(): HTMLElement {
    const list = el("div", "fb-marks");
    if (this.#marks.length === 0) {
      list.append(
        el("p", "fb-search__note", {
          textContent: "No marked pages yet. Use the bookmark button to mark one.",
        }),
      );
      return list;
    }
    const { first, last } = this.#book.pageWindow;
    for (const index of this.#marks) {
      // A mark can outlive a change to the published window, so it is filtered like a
      // thumbnail rather than trusted.
      if (index < first || index > last) continue;
      const page = this.#manifest.pages[index];
      const row = el("div", "fb-mark-row");
      const open = el("button", "fb-mark-open", { type: "button" });
      open.append(
        el("img", "", { src: page?.images.thumb ?? "", alt: "", loading: "lazy" }),
        el("span", "", { textContent: `Page ${index + 1}` }),
      );
      open.addEventListener("click", () => this.goTo(index));
      const drop = button("close", `Remove the mark on page ${index + 1}`, () => {
        this.#writeMarks(this.#marks.filter((p) => p !== index));
        this.#syncMark();
        this.#showPanel("bookmarks");
      });
      drop.classList.add("fb-mark-drop");
      row.append(open, drop);
      list.append(row);
    }
    return list;
  }

  /** The fill width for a page index, as a CSS percentage. */
  /** Write the rail's progress. One property, whichever axis the bar is on. */
  #setRail(page: number): void {
    this.#railFill.style.setProperty("--fb-rail-at", this.#railWidth(page));
  }

  #railWidth(page: number): string {
    /*
     * Across the window, not the document. On a book published showing pages 40-60 the rail
     * would otherwise start two thirds full and never reach the left end, which reads as the
     * reader having already read something they have not.
     */
    const { first, last } = this.#book.pageWindow;
    const span = last - first;
    const at = clamp(page - first, 0, Math.max(0, span));
    return `${span > 0 ? Math.round((at / span) * 100) : 100}%`;
  }

  /**
   * Turn the progress rail into a scrubber.
   *
   * The rail already reported position continuously; this lets a reader point at a position
   * instead. It is the one control that makes a long document navigable without opening a
   * panel — a 62-page catalogue is four presses of the thumbnail chip away from page 40, and
   * one drag away from it here.
   *
   * **It commits on release, not continuously, and that is the whole design.** Mapping every
   * pointermove to `goTo` would ask the book to turn on every frame of the gesture: each one
   * cancels a turn already in flight, so a scrub across a long book is a queue of turns none
   * of which finishes, and the reader watches a stutter instead of a scrub. So the gesture
   * moves the fill and the counter, and the book goes once, to where the finger let go. The
   * `#scrub` field is what keeps `#onFlip` from writing the fill back underneath the gesture.
   *
   * A real `role="slider"` rather than a div with handlers, because the alternative is a
   * control that a keyboard cannot reach and a screen reader cannot name — and `npm run a11y`
   * asserts that every focus stop is named and ringed.
   */
  #makeRailScrubbable(rail: HTMLElement): void {
    this.#rail = rail;
    rail.classList.add("is-interactive");
    rail.tabIndex = 0;
    rail.setAttribute("role", "slider");
    rail.setAttribute("aria-label", "Page");
    /*
     * The bounds are set in `#onFlip`, not here.
     *
     * They describe the published window rather than the document, and the window comes off
     * `#book` — which does not exist yet: this runs inside `#buildToolbar`, and the toolbar is
     * built before `new Book(...)` is assigned. Reading it here threw on mount, which is
     * exactly the failure this file's mount test was written for.
     */

    /**
     * Which page a point on the rail means.
     *
     * Measured along whichever axis the rail is long on, because a side-placed bar stands it
     * upright — reading `clientX` there would scrub against a 2px width and snap between the
     * first and last page.
     */
    const pageAt = (e: PointerEvent): number => {
      const box = rail.getBoundingClientRect();
      const vertical = box.height > box.width;
      const span = vertical ? box.height : box.width;
      if (span <= 0) return this.#book.currentPage;
      let f = vertical ? (e.clientY - box.top) / span : (e.clientX - box.left) / span;
      // Laid out by the document's direction, so an RTL book runs the other way and a
      // fraction measured from the left edge would scrub backwards. A vertical rail runs top
      // to bottom in both, so the mirror does not apply to it.
      if (!vertical && this.#root.dir === "rtl") f = 1 - f;
      // Across the window the rail actually spans, matching `#railWidth`.
      const { first, last } = this.#book.pageWindow;
      return first + Math.round(clamp(f, 0, 1) * (last - first));
    };

    const preview = (page: number): void => {
      this.#scrub = page;
      this.#setRail(page);
      const spread = this.#book.spread && page > 0 && page < this.#manifest.pageCount - 1;
      this.#indicator.textContent = this.#counterText(page, spread);
    };

    const onDown = (e: PointerEvent): void => {
      // Primary button only; a right-click on the rail is not a jump.
      if (e.button !== 0) return;
      rail.setPointerCapture(e.pointerId);
      preview(pageAt(e));
      e.preventDefault();
    };
    const onMove = (e: PointerEvent): void => {
      if (this.#scrub === null) return;
      preview(pageAt(e));
    };
    const onUp = (e: PointerEvent): void => {
      const target = this.#scrub;
      // Cleared before navigating, so `#onFlip` owns the fill again by the time it runs.
      this.#scrub = null;
      if (rail.hasPointerCapture(e.pointerId)) rail.releasePointerCapture(e.pointerId);
      if (target !== null) this.goTo(target);
    };
    /*
     * A cancelled pointer is not a quiet release.
     *
     * The platform takes a gesture away for reasons that have nothing to do with intent — a
     * system gesture, a call arriving — and committing a jump on one sends the reader to
     * wherever their finger happened to be. Put the fill back instead.
     */
    const onCancel = (): void => {
      this.#scrub = null;
      this.#setRail(this.#book.currentPage);
      this.#onFlip();
    };

    const onKey = (e: KeyboardEvent): void => {
      const page = this.#book.currentPage;
      const { first, last } = this.#book.pageWindow;
      // Arrows step, PageUp/Down take a tenth of the book, Home/End go to its ends — which
      // are the window's ends, so End on a windowed book lands on its last readable page
      // rather than bouncing off a bound the reader cannot see.
      const jump = Math.max(1, Math.round((last - first + 1) / 10));
      /*
       * Mirrored for RTL, like `pageAt` above.
       *
       * Without this the two halves of one control disagree: dragging right moved forward
       * through an RTL book and pressing Right moved back. The vertical keys are not
       * mirrored — a page still comes after the one above it in both directions.
       */
      const forward = this.#root.dir === "rtl" ? -1 : 1;
      /*
       * A table rather than a ternary chain. There are eight keys here and the RTL mirror
       * applies to two of them, which a nested conditional expresses badly enough that the
       * first attempt at this mangled its own nesting.
       */
      const moves: Record<string, number> = {
        ArrowRight: page + forward,
        ArrowLeft: page - forward,
        ArrowUp: page + 1,
        ArrowDown: page - 1,
        PageDown: page + jump,
        PageUp: page - jump,
        Home: first,
        End: last,
      };
      const to = e.key in moves ? moves[e.key] : null;
      if (to === null) return;
      // Stopped here so the document-level handler does not also turn the page, which would
      // move two leaves for one key.
      e.preventDefault();
      e.stopPropagation();
      this.goTo(clamp(to, first, last));
    };

    rail.addEventListener("pointerdown", onDown);
    rail.addEventListener("pointermove", onMove);
    rail.addEventListener("pointerup", onUp);
    rail.addEventListener("pointercancel", onCancel);
    rail.addEventListener("keydown", onKey);
    /*
     * Two more ways a gesture ends without a pointerup, both of which `book.ts` already
     * covers for the fold drag and neither of which this had.
     *
     * `lostpointercapture` fires when the platform takes capture away; a window blur covers
     * the case where it does not. Without them a scrub interrupted by an alert or a tab
     * switch left `#scrub` set for the rest of the session — and `#onFlip` skips writing the
     * fill while it is set, so the rail froze and never moved again however many pages the
     * reader turned. Springing back rather than committing, for the reason `onCancel` gives.
     */
    rail.addEventListener("lostpointercapture", onCancel);
    const onBlur = () => {
      if (this.#scrub !== null) onCancel();
    };
    window.addEventListener("blur", onBlur);
    this.#detach.push(() => window.removeEventListener("blur", onBlur));
  }

  #onFlip(): void {
    const page = this.#book.currentPage;
    const total = this.#manifest.pageCount;
    const spread = this.#book.spread && page > 0 && page < total - 1;

    this.#indicator.textContent = this.#counterText(page, spread);
    // Not while a finger is on the rail: the reader is pointing at a page and the book
    // has not gone there yet, so the fill belongs to the gesture until it is released.
    if (this.#scrub === null) this.#setRail(page);
    if (this.#rail) {
      const { first, last } = this.#book.pageWindow;
      // Restated each flip rather than once: it is one `setAttribute` on an element that
      // exists, and a re-theme can move the window under a mounted book.
      this.#rail.setAttribute("aria-valuemin", String(first + 1));
      this.#rail.setAttribute("aria-valuemax", String(last + 1));
      this.#rail.setAttribute("aria-valuenow", String(page + 1));
    }
    // The mark button's meaning is a fact about the page, so it changes on every turn.
    this.#syncMark();
    this.#rail?.setAttribute("aria-valuetext", this.#counterText(page, spread));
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
    this.#showPanel(panel);
  }

  /**
   * Draw a panel's contents.
   *
   * Extracted from `#toggle` because the marks panel is a snapshot of mutable state: marking
   * a page while it is open has to redraw it, and calling `#toggle` to do that would close it.
   */
  #showPanel(panel: Exclude<Panel, null>): void {
    this.#panelEl.replaceChildren(
      this.#panelHeader(panel),
      panel === "thumbnails"
        ? this.#thumbnails()
        : panel === "toc"
          ? this.#tocList()
          : panel === "bookmarks"
            ? this.#bookmarkList()
            : this.#searchPanel(),
    );
  }

  #panelHeader(panel: Exclude<Panel, null>): HTMLElement {
    const head = el("div", "fb-panel__head");
    const labels = {
      thumbnails: "Pages",
      toc: "Contents",
      search: "Search",
      bookmarks: "Marks",
    };
    head.append(el("h2", "", { textContent: labels[panel] }));
    head.append(button("close", "Close panel", () => this.#toggle(panel)));
    return head;
  }

  #thumbnails(): HTMLElement {
    const list = el("div", "fb-thumbs");
    // Only the published window. Offering a thumbnail for a page the book will not open is
    // a control that does nothing, and the reader has no way to tell which kind it is.
    const { first, last } = this.#book.pageWindow;
    for (const page of this.#manifest.pages) {
      if (page.index < first || page.index > last) continue;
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
    const { first, last } = this.#book.pageWindow;
    const render = (entries: TocEntry[], depth: number) => {
      for (const entry of entries) {
        // An outline entry naming a page outside the window is dropped, along with its
        // children — a chapter that is not published has no readable sections either.
        if (entry.page < first || entry.page > last) continue;
        const item = el("button", "fb-toc__item", { type: "button" });
        item.style.paddingInlineStart = `${12 + depth * 16}px`;
        /*
         * Authored colours, set as custom properties rather than as `color` directly, so the
         * stylesheet keeps deciding what is ink and what is a band — an entry with a
         * background needs its padding and radius adjusted too, and that belongs in CSS.
         *
         * Only accepted as a hex colour. These arrive from a PDF outline or an editor field
         * and land in a style attribute, so anything looser is a stylesheet a reader did not
         * agree to load.
         */
        if (isHexColour(entry.colour)) item.style.setProperty("--fb-toc-ink", entry.colour!);
        if (isHexColour(entry.background)) {
          item.style.setProperty("--fb-toc-band", entry.background!);
          item.classList.add("has-band");
        }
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
      const all = await this.#text.search(query);
      // A slower earlier query must not overwrite a newer one's results.
      if (mine !== token) return;

      /*
       * Matches inside the published window only.
       *
       * Filtered here rather than in `TextSource`, which is given the whole text layer and
       * has no opinion about what is published — and a hit the reader can see but not open
       * would advertise the contents of a page the book was published without.
       */
      const { first, last } = this.#book.pageWindow;
      const hits = all.filter((hit) => hit.page >= first && hit.page <= last);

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

    const events = ["pointermove", "pointerdown", "keydown", "wheel"] as const;
    for (const event of events) {
      this.#root.addEventListener(event, wake, { passive: true });
    }
    // On the root, which `destroy` empties but does not itself discard — the caller gave us
    // that element and gets it back. A wake left bound would re-add `is-idle` to it.
    this.#detach.push(() => {
      for (const event of events) this.#root.removeEventListener(event, wake);
    });
    wake();
  }

  #bindKeyboard(): void {
    this.#root.tabIndex = 0;
    const onKeyDown = (event: KeyboardEvent) => {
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
    };
    // On the document rather than the root, deliberately: the book has to answer an arrow
    // key without having been clicked first, and focus is somewhere else on the page for
    // most of a reader's visit. That reach is exactly why it has to be given back — see
    // `#detach`.
    document.addEventListener("keydown", onKeyDown);
    this.#detach.push(() => document.removeEventListener("keydown", onKeyDown));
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

/**
 * Is this colour light enough that the book needs a firmer shadow?
 *
 * The stage exists to be darker than the paper. When somebody picks a pale colour it is not,
 * and the page loses its edge — so `fb--light-stage` strengthens the drop shadow, which is
 * the same switch the pale built-in treatments use.
 *
 * Perceptual weights rather than a mean: #ffff00 and #0000ff have the same average and are
 * not remotely equally light, and the yellow is the one that needs the shadow.
 */
function isLight(hex: string): boolean {
  const value = hex.replace("#", "");
  const full =
    value.length === 3
      ? value
          .split("")
          .map((c) => c + c)
          .join("")
      : value;
  const n = Number.parseInt(full.slice(0, 6), 16);
  if (!Number.isFinite(n)) return false;
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 140;
}

/**
 * A hex colour and nothing else.
 *
 * Authored colours reach the viewer from a PDF outline or an editor field and are written
 * into a `style` attribute, which makes anything looser a stylesheet the reader did not agree
 * to load — `url(...)`, a custom property reference, or simply a value that breaks the
 * declaration and takes the rest of the rule with it. Three or six digits, with the hash,
 * matching what the theme's own `backgroundColor` accepts.
 */
function isHexColour(value: string | null | undefined): boolean {
  return typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value);
}

/**
 * Somewhere a logo may point.
 *
 * The same four schemes an authored link may use. The authoring side already refuses
 * anything else — see `readOverlay` in the web app — and this is the second check, because a
 * manifest can also be handed to the viewer directly and a logo is a link the reader never
 * asked to follow.
 */
function isLinkable(value: string | null | undefined): boolean {
  if (typeof value !== "string" || value.trim() === "") return false;
  try {
    return ["http:", "https:", "mailto:", "tel:"].includes(new URL(value).protocol);
  } catch {
    // Not absolute, so not something to open in a new tab.
    return false;
  }
}
