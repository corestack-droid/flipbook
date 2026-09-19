import type { PaletteName, TypePairName } from "./palettes.js";

/**
 * The manifest is the contract between ingest and the viewer.
 *
 * The viewer knows nothing else — no database, no API, no framework. Give it a
 * manifest URL and it renders a book. Keep it that way: anything the viewer
 * needs goes in here, and nothing else does.
 *
 * All geometry is normalised to 0..1 relative to the page box, so a manifest is
 * resolution-independent and survives re-rendering at different scales.
 */

export const MANIFEST_VERSION = 1 as const;

/** Named presets, not physics parameters. See SPEC.md §1.4. */
export type PageEffect =
  | "magazine"
  | "book"
  | "album"
  | "notebook"
  | "slideshow"
  | "cards"
  | "coverflow"
  | "onepage";

export const PAGE_EFFECTS: readonly PageEffect[] = [
  "magazine",
  "book",
  "album",
  "notebook",
  "slideshow",
  "cards",
  "coverflow",
  "onepage",
];

/** Normalised rect: [x, y, width, height], each 0..1 from the page's top-left. */
export type NormRect = [x: number, y: number, w: number, h: number];

export type LinkTarget =
  | { type: "url"; url: string }
  /** 0-based index into `pages`. */
  | { type: "page"; page: number };

export interface LinkAnnotation {
  rect: NormRect;
  target: LinkTarget;
}

/**
 * Something placed on a page after the fact.
 *
 * Distinct from `LinkAnnotation`, which is extracted *from* the PDF and cannot be
 * edited — these are authored, so they carry an `id` the editor can select, move
 * and delete by, and they survive a re-render because they live on the book row
 * rather than being derived from the document.
 *
 * A discriminated union rather than one shape with optional fields: a video
 * overlay with a `page` target or a link with a `poster` is nonsense, and the
 * type system may as well say so.
 *
 * `rect` is normalised, so it holds at any zoom and needs no recomputation on
 * resize — the reference product stores pixels against the rendered page size and
 * recalculates on every layout, which is the same information the harder way.
 */
export type OverlayKind = "link" | "image" | "video" | "embed" | "audio";

interface OverlayBase {
  /** Stable across edits. Generated when the overlay is created. */
  id: string;
  rect: NormRect;
  /** Accessible name, and the tooltip. Optional but strongly encouraged. */
  label?: string;
}

export type Overlay =
  | (OverlayBase & { kind: "link"; target: LinkTarget })
  /** Opens larger on click — a detail shot, a size chart. */
  | (OverlayBase & { kind: "image"; url: string })
  /**
   * An uploaded file, played in place.
   *
   * Muted and looping by default, which is what makes it read as part of the page
   * rather than as a player dropped on top of it. Unmuted video that starts on its
   * own is the thing people hate about interactive documents.
   */
  | (OverlayBase & {
      kind: "video";
      url: string;
      poster?: string;
      loop: boolean;
      muted: boolean;
    })
  /** YouTube, Vimeo or any embeddable URL. An iframe, so it cannot be clipped. */
  | (OverlayBase & { kind: "embed"; url: string })
  | (OverlayBase & { kind: "audio"; url: string; loop: boolean });

/**
 * Authored overlays, keyed by page index as a string.
 *
 * Stringly-keyed because this round-trips through JSON — on the book row and in
 * the manifest — and JSON object keys are strings whatever they started as.
 */
export type OverlayMap = Record<string, Overlay[]>;

/**
 * Ask for an email before the book opens.
 *
 * Not protection, and the wording of everything around it should never imply
 * otherwise: the assets stay on public URLs, so anyone determined reads the book
 * without giving an address. It is a request at the door, which is what a lead
 * form is, and pretending otherwise would be the dishonest kind of feature.
 *
 * `mode` is an enum rather than a boolean because "after a few pages" is the
 * obvious next option, and a boolean would have to be replaced to add it.
 */
export interface LeadGate {
  /**
   * `before` asks at the door; `after` lets somebody read a little first.
   *
   * `after` converts better and is kinder — a reader who has seen three pages knows
   * what they are giving an address for. It is also the weaker of the two, because
   * by then they have read three pages, which is exactly the trade being made.
   */
  mode: "off" | "before" | "after";
  /** Pages readable before `after` asks. Ignored in the other modes. */
  afterPages?: number;
  /** Shown above the form. Falls back to something sensible when empty. */
  headline?: string;
  /** A line of explanation — who is asking, and what for. */
  note?: string;
  /** Ask for a name as well as an address. */
  askName: boolean;
}

export const DEFAULT_LEAD_GATE: LeadGate = { mode: "off", askName: true, afterPages: 3 };

/** Bounds for `afterPages`: at least one page read, and not so many it never fires. */
export const AFTER_PAGES_MIN = 1;
export const AFTER_PAGES_MAX = 50;

/**
 * One positioned run of text. Powers selection, search, SEO and screen readers
 * — the reason we keep a real text layer over the canvas instead of shipping
 * bare images. See SPEC.md §2.
 */
export interface TextSpan {
  rect: NormRect;
  text: string;
}

/**
 * The text layer ships separately from the manifest and loads on demand.
 *
 * Measured on a 14-page paper, text was 98% of the manifest (269KB of 275KB),
 * which projects to a 9MB blocking fetch for a 500-page book. Nothing on screen
 * needs it until the reader searches or selects, so the manifest stays ~420
 * bytes per page and this arrives lazily.
 */
export interface TextLayer {
  version: typeof MANIFEST_VERSION;
  /** Indexed by page, parallel to `Manifest.pages`. */
  pages: TextSpan[][];
}

export interface PageImages {
  /** ~200px wide. Thumbnail drawer. */
  thumb: string;
  /**
   * ~960px wide, optional.
   *
   * The same read view at the size a 1x display actually paints. Offered
   * alongside `screen` in a `srcset` so the browser picks by density instead of
   * every reader decoding the Retina image — see VARIANT_WIDTH.
   *
   * Optional because books ingested before it existed do not have one, and a
   * missing variant must degrade to "everyone gets `screen`", which is exactly
   * what those books did before. The viewer omits it from the srcset rather
   * than pointing at a URL that would 404.
   */
  compact?: string;
  /** ~1600px wide. Default read resolution, and what a 2x display is served. */
  screen: string;
  /**
   * ~3000px wide, optional.
   *
   * Superseded by rendering the source PDF with PDF.js at the requested scale,
   * which is both sharper at any magnification and 68% cheaper to store. Kept
   * in the contract so pre-existing books keep working, and as the fallback for
   * documents published without their source.
   */
  zoom?: string;
}

export interface Page {
  /** 0-based. */
  index: number;
  /** Intrinsic size in PDF points. Pages in one book need not match. */
  width: number;
  height: number;
  images: PageImages;
  /** Tiny inline base64 WebP shown blurred while the real image loads. */
  lqip?: string;
  links: LinkAnnotation[];
  /**
   * Authored overlays. Absent on books published before they existed, which is
   * why it is optional rather than an empty array — a manifest written last week
   * stays valid.
   */
  overlays?: Overlay[];
}

export interface TocEntry {
  title: string;
  /** 0-based index into `pages`. */
  page: number;
  children?: TocEntry[];
  /**
   * Ink for this entry, as a hex colour.
   *
   * A contents list for a catalogue is often a set of sections people recognise by colour
   * before they read the words — a season, a product line — and carrying that through from
   * the document is cheaper than asking a reader to match names. Absent means the panel's
   * own ink, which is what every entry looked like before this existed.
   */
  colour?: string | null;
  /** A background for the entry, so a section can read as a band rather than a line. */
  background?: string | null;
}

export interface ViewerControls {
  download: boolean;
  /**
   * Print the rendered pages.
   *
   * Separate from `download` on purpose: an owner may be happy for a catalogue
   * to be printed and not happy to hand over the source PDF, and the reverse.
   */
  print: boolean;
  fullscreen: boolean;
  share: boolean;
  prevNext: boolean;
  /**
   * Jump straight to the cover or the back page.
   *
   * Separate from `prevNext` because they answer different needs: stepping is how you
   * read, jumping to an end is how you get out of a long document. A short book has
   * little use for it and a catalogue has a lot.
   */
  firstLast: boolean;
  /** The magnifier. Off is a legitimate choice for a document meant to be skimmed. */
  zoom: boolean;
  thumbnails: boolean;
  toc: boolean;
  search: boolean;
  sound: boolean;
  /**
   * The progress rail as a control, not just a readout.
   *
   * On by default, because the rail is drawn either way and letting a reader point at a
   * position costs them nothing. Off leaves it exactly as it was — a continuous report of
   * how far through the document they are, which is worth keeping even when scrubbing is
   * not wanted.
   */
  slider: boolean;
  /**
   * Let a reader mark pages and come back to them.
   *
   * Off by default. It is the only control here that creates state, and a book most readers
   * pass through once does not need it — a catalogue somebody works from over a week does.
   *
   * Distinct from `toc`, which is the author's contents list and arrives with the document.
   * These are the reader's own, kept in their browser, and never sent anywhere.
   */
  bookmarks: boolean;
}

export interface Theme {
  effect: PageEffect;
  /**
   * Named palette.
   *
   * No longer editable and no longer applied: the viewer's chrome uses one fixed set of
   * tokens for every book. Kept on the type because thousands of stored themes carry it and
   * a reader is better served by a field being ignored than by a manifest failing to parse.
   *
   * @deprecated Nothing reads this.
   */
  palette?: PaletteName;
  /** @deprecated Replaced by nothing. The chrome's accent is fixed. */
  accent?: string | null;
  typePair: TypePairName;
  /** Multiplies every font size. 0.8–1.3. */
  typeScale: number;
  logoUrl?: string | null;
  /**
   * Where the logo sits, and what it does when clicked.
   *
   * `brand` is where it has always gone — beside the title in the header — and stays the
   * default so no published book moves. The four corners float it over the stage instead,
   * which is what an owner wants when the book is embedded and the header is not shown.
   */
  logoPlacement?: "brand" | "top-left" | "top-right" | "bottom-left" | "bottom-right";
  /** Logo width as a fraction of the stage, 0.04–0.4. Ignored for `brand`. */
  logoWidth?: number;
  /**
   * Where the logo links to.
   *
   * Opened in a new tab, and validated against the same scheme allow-list every other
   * authored URL goes through — a logo is a link a reader did not ask for, so it has no
   * business being the one place a `javascript:` URL gets in.
   */
  logoLink?: string | null;
  /**
   * A soundtrack for the whole book.
   *
   * Never plays on its own. Browsers block autoplay with sound and are right to —
   * a document that starts making noise in a tab somebody opened in the background
   * is a bug however nice the track is. The viewer shows a toggle and starts
   * paused, so the first note is always a decision.
   */
  audioUrl?: string | null;
  rtl: boolean;
  /**
   * How many pages to show at once.
   *
   * `adaptive` is the default and the right answer for almost everything: a book's
   * leaves are portrait, so two of them side by side is a book — but two landscape
   * leaves side by side is a letterbox strip, and one of them filling the window reads
   * far better. The other two settings are for the cases where the document knows
   * better than the heuristic.
   */
  disposition: "adaptive" | "double" | "single";
  /*
   * The background: one setting with three possible sources, in this order.
   *
   * A picture wins over a colour, a colour wins over a built-in treatment, and with none of
   * them the stage is plain white. They are mutually exclusive in the editor — choosing any
   * one clears the others — and the order here only decides what happens to a theme that
   * somehow carries two, which is a stored-data question rather than a UI one.
   */
  /** A picture behind the book, uploaded by whoever owns it. */
  backgroundUrl: string | null;
  /** A flat colour behind the book. Hex with a leading `#`. */
  backgroundColor?: string | null;
  /** One of the built-in stage treatments, by id. CSS rather than an image. */
  backgroundPreset: string | null;
  /*
   * How an uploaded picture sits on the stage. Ignored for a colour or a preset, which have
   * no size or position to argue about.
   */
  /** `cover` fills and crops, `contain` fits whole, `tile` repeats, `stretch` distorts. */
  backgroundSize?: "cover" | "contain" | "tile" | "stretch";
  /** A CSS `background-position` keyword pair, e.g. `center`, `bottom center`. */
  backgroundPosition?: string;
  /** 0–1. How much of the picture shows; the stage colour is behind it. */
  backgroundOpacity?: number;
  /** Blur radius in pixels, 0–40. A backdrop that stays behind the reading. */
  backgroundBlur?: number;
  /*
   * How the paper itself is treated: the block of leaves at the fore edge, the shadow
   * the book casts, its corners, and where a leaf that stands alone sits.
   *
   * Optional, and every one of them defaults to the book as it was drawn before it was
   * a setting — so a manifest written before these existed keeps its appearance exactly,
   * which is why the viewer reads them as `!== false` rather than `=== true`. The one
   * exception is `roundedCorners`, whose default is off for the same reason: square is
   * what the paper already was.
   */
  /** The stack of leaves at the fore edge, thickening on one side as the book is read. */
  pageDepth?: boolean;
  /** Whether that stack resolves into individual leaves or reads as one solid edge. */
  pageEdges?: boolean;
  /** The shadow the paper casts: on the stage, and from a page in flight. */
  pageShadow?: boolean;
  /** Rounded paper corners, rather than the cut edge of a trimmed page. */
  roundedCorners?: boolean;
  /**
   * Boards on the outside: the front and back leaves hinge about the spine instead of curling.
   *
   * Geometry, not paint — a board's silhouette is a straight edge sweeping an arc, and no
   * amount of shading makes a barrel look like one, which is why `hinge()` in `packages/curl`
   * is a second deformation rather than a stiffer setting on the first.
   *
   * Undefined follows the effect: `book` means boards, everything else means soft stock. Set
   * explicitly to separate the two, which is worth doing in both directions — a magazine with
   * a stiff cover is a real thing to want, and so is the book look on stock that should stay
   * soft throughout.
   */
  hardCovers?: boolean;
  /**
   * The valley down the middle of a spread.
   *
   * On by default, because a bound book has one and it is drawn in two places that must
   * agree — `.fb-page::after` for the non-fold effects and `leaf.frag.ts`'s gutter term for
   * the canvas (see `light.ts`, which holds the numbers both read). Off is for documents that
   * are not really books: a slide deck exported two-up, a certificate, anything where the
   * fold is presentation rather than binding.
   *
   * Independent of whether a valley is *possible*: a lone cover has no facing page, so there
   * is nothing for a gutter to sit between, and that stays true whatever this says.
   */
  centreGutter?: boolean;
  /**
   * Binding hardware along the spine: a stitched, sewn or coiled edge rather than a bare fold.
   *
   * Off by default — a perfect-bound book shows no hardware, which is what the paper already
   * looked like. `notebook` has drawn its own stitched spine since before this existed and
   * keeps doing so; this makes the same treatment available to the other fold effects instead
   * of it being one effect's private decoration.
   */
  pageBinding?: boolean;
  /**
   * Centre a leaf that has no facing page — a cover, or the back of an even-length book.
   *
   * On, the book narrows to the one leaf and centres it. Off, it stays on the half of the
   * spread it belongs to, leaving the other half empty, which is what an owner wants when
   * the cover is meant to read as the right-hand page of a spread.
   *
   * Geometry rather than paint, unlike the four above: the viewer re-measures the book when
   * this changes.
   */
  centreSingle?: boolean;
  /**
   * The page the book opens on, 1-based.
   *
   * Loses to an explicit `startPage` and to a `#page=` link, and that order is the point: a
   * shared link names a page on purpose, and a reader following one should land where the
   * sender meant rather than on the owner's default. Absent opens the cover.
   */
  loadPage?: number;
  /*
   * — the control bar —
   *
   * Three axes rather than the reference product's raw CSS string. A stylesheet field is a
   * support burden with no upper bound on what it can break, and the three things owners
   * actually reach for are how big the bar is, which edge it sits on, and how heavy the
   * glyphs read. Each of these is a token the stylesheet already understands.
   */
  /** Scales the whole bar — glyphs, padding and hit targets together. */
  controlsSize?: "sm" | "md" | "lg";
  /**
   * Which edge the bar sits on. The two side placements stand it upright.
   *
   * `bottom` is where it has always been and stays the default. A vertical bar down one side
   * is what a landscape document wants, where horizontal space is the scarce kind.
   */
  controlsPlacement?: "bottom" | "top" | "left" | "right";
  /**
   * Glyph stroke weight.
   *
   * A stylistic axis rather than a second icon set: the reference product ships seven sets of
   * the same shapes, and the difference a reader registers between them is mostly weight.
   * One set drawn once and stroked three ways is the same range of looks without seven
   * chances for one glyph to be wrong.
   */
  controlsWeight?: "hairline" | "regular" | "bold";
  /**
   * Publish only part of the document: the first and last readable pages, 1-based inclusive.
   *
   * For a document whose file carries more than its audience should see — a press kit with
   * an internal appendix, a catalogue whose price list is for a different region. The pages
   * outside the window are not navigable, are absent from the thumbnails and the contents,
   * and are not searched.
   *
   * **It is a window, not protection**, and nothing in the viewer should imply otherwise: a
   * page's image is still on a public URL and still in the manifest, so anyone who wants the
   * rest can have it. That is the same honest line `LeadGate` draws — if a page must not be
   * readable, it must not be published, and `startPage`/`endPage` is a presentation choice
   * rather than a lock.
   *
   * Page numbers stay the document's own inside the window: opening a book windowed to 5–20
   * shows "Page 05", not "Page 01". Renumbering would make a deep link mean two things.
   */
  startPage?: number;
  /** The last readable page, 1-based inclusive. See `startPage`. */
  endPage?: number;
  controls: ViewerControls;
}

export interface Manifest {
  version: typeof MANIFEST_VERSION;
  id: string;
  title: string | null;
  subtitle: string | null;
  pageCount: number;
  /**
   * Which render produced this.
   *
   * Page URLs carry it as `?v=`, so a re-render is a new set of URLs even though the
   * storage keys are unchanged. Optional: manifests written before this existed do not
   * have one, and their URLs are simply unstamped.
   */
  revision?: string;
  pages: Page[];
  toc: TocEntry[];
  theme: Theme;
  /** Source PDF, when the owner allows downloads. */
  pdfUrl: string | null;
  /** Lazily-fetched `TextLayer`. Null when the PDF had no extractable text. */
  textUrl: string | null;
  createdAt: string;
}

export const DEFAULT_CONTROLS: ViewerControls = {
  /*
   * Off, and this one is a safety default rather than a taste one.
   *
   * Anyone can upload here without an account, and the thing this product serves
   * is the *rendered* pages — the original file is the one that can carry a
   * payload, and offering it puts this app in the business of redistributing a
   * stranger's PDF. An owner turns it on for their own document in one click.
   *
   * The server's creation-time default is `sourceDownloadDefault()` in
   * `core/config.ts`, which reads `DEFAULT_DOWNLOAD` so an install whose uploads
   * are all trusted can have the old behaviour back. This constant is what the
   * *viewer* falls back to for a manifest that predates a flag, which is why it
   * cannot read the environment itself: it runs in the browser.
   */
  download: false,
  print: true,
  fullscreen: true,
  share: true,
  prevNext: true,
  // Off by default: two more buttons in the bar for something most readers of most
  // documents never reach for. Owners of long catalogues turn it on.
  firstLast: false,
  zoom: true,
  thumbnails: true,
  toc: true,
  search: true,
  sound: false,
  slider: true,
  bookmarks: false,
};

export const DEFAULT_THEME: Theme = {
  effect: "magazine",
  typePair: "lora",
  typeScale: 1,
  logoUrl: null,
  audioUrl: null,
  rtl: false,
  disposition: "adaptive",
  backgroundUrl: null,
  backgroundColor: null,
  backgroundPreset: null,
  // Only consulted for an uploaded picture. `cover` because a backdrop that crops reads
  // better than one that letterboxes, and full opacity because dimming is a choice.
  backgroundSize: "cover",
  backgroundPosition: "center",
  backgroundOpacity: 1,
  backgroundBlur: 0,
  // The paper as it was drawn before any of this was a setting. Listed rather than left
  // to the viewer's fallbacks so that the default is stated in one place, and so a new
  // book's stored theme says what it is instead of being silent about five fields.
  pageDepth: true,
  pageEdges: true,
  pageShadow: true,
  roundedCorners: false,
  centreSingle: true,
  controls: DEFAULT_CONTROLS,
};
