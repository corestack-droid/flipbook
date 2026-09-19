import * as mupdf from "mupdf";
import {
  DEFAULT_CONTROLS,
  DEFAULT_THEME,
  IMMUTABLE,
  MANIFEST_VERSION,
  VARIANT_WIDTH,
  keys,
  revisionToken,
  stamp,
  type Manifest,
  type Page,
  type RenderOptions,
  type Renderer,
  type Storage,
  type LinkAnnotation,
  type TextLayer,
  type TextSpan,
  type Theme,
  type TocEntry,
  type Variant,
  type ViewerControls,
} from "@flipbook/core";
import { sourceDownloadDefault } from "@flipbook/core/config";
import { extractLinks, extractText, extractToc, type PageBounds } from "./extract.js";
import { encodeSlot, rasterise } from "./rasterize.js";
import { halfBounds, planPages, type Plan, type Size } from "./plan.js";

/**
 * Every variant this renderer produces, derived rather than restated.
 *
 * `VARIANT_WIDTH` is the one place a variant's size is declared, so it is also the one place
 * the set is decided. A hand-written second copy of this list is how the password gate came
 * to leak `compact`: two enumerations of the same set, one updated for a variant that was
 * removed and not for the one that was added. `RasterisedPage.variants` is a
 * `Record<Variant, …>`, so adding a width already fails to compile in `rasterize.ts` until it
 * is encoded; deriving here means the same addition is uploaded and reaches the manifest
 * without a third edit anyone has to remember.
 */
const VARIANTS = Object.keys(VARIANT_WIDTH) as Variant[];

/**
 * MuPDF-backed renderer.
 *
 * This is the only file in the codebase that knows MuPDF exists. Everything
 * else talks to the `Renderer` interface (SPEC.md §3), so replacing the engine
 * — or delegating to a hosted conversion API — never leaves this module.
 */
/**
 * The most book pages one document may become.
 *
 * A ceiling on work, not on ambition: every page costs a render at up to
 * `MAX_MASTER_PIXELS`, three WebP encodes, a text extraction and four storage writes, and
 * the worker is single-file. 1,500 pages is far beyond any catalogue, lookbook or report
 * this is for, and still bounds one job to something a queue can absorb.
 *
 * Raise it by measuring, not by taste — the number that matters is how long one document
 * can hold the only worker, and that is pages times seconds-per-page on the slowest host
 * you run.
 */
export const MAX_PAGES = 1500;

/**
 * And the same ceiling on the PDF's own sheets, checked first.
 *
 * Separate from `MAX_PAGES` because spread splitting sits between them: a print export is
 * cut two leaves to the sheet, so sheets bound pages from below rather than equalling them.
 * Checking sheets first means a pathological document is refused before `measure()` walks
 * every page to size it.
 */
export const MAX_SHEETS = MAX_PAGES;

export class MuPdfRenderer implements Renderer {
  async render(
    source: Uint8Array,
    storage: Storage,
    options: RenderOptions,
  ): Promise<Manifest> {
    const { bookId } = options;
    const doc = mupdf.Document.openDocument(source, "application/pdf");

    try {
      if (doc.needsPassword()) {
        throw new IngestError(
          "PASSWORD_PROTECTED",
          "This PDF is password protected.",
        );
      }

      const sheetCount = doc.countPages();
      if (sheetCount === 0) {
        throw new IngestError("EMPTY", "This PDF has no pages.");
      }
      /*
       * Refuse a document that would monopolise the worker, before rendering a single page.
       *
       * The upload gate is a byte count, and bytes are a poor proxy for cost: a 200KB PDF
       * can carry twenty thousand pages, because a page that draws almost nothing compresses
       * to almost nothing. Cost scales with *pages*, at up to `MAX_MASTER_PIXELS` of raster
       * and three WebP encodes each — so the ceiling belongs here, on the quantity that
       * actually drives the work.
       *
       * This is the check DEPLOY.md meant by "nothing that notices a 128 MB file of noise".
       * Without it one upload occupies the only worker for hours while every other book in
       * the queue waits behind it, and that needs no malice at all — a scanned archive does
       * it by accident.
       *
       * Checked before `planPages`, and again after, because cutting spreads can double the
       * count: a 600-sheet print export is 1,200 book pages.
       */
      if (sheetCount > MAX_SHEETS) {
        throw new IngestError(
          "TOO_MANY_PAGES",
          `This PDF has ${sheetCount} pages — the limit is ${MAX_SHEETS}.`,
        );
      }

      /*
       * How many book pages this PDF really holds, which is not always how many pages it
       * has. A print export carries spreads — two leaves per PDF page — and has to be cut
       * into leaves or the design's gutter ends up running down the middle of a page.
       */
      const plan = planPages(measure(doc, sheetCount));
      const pageCount = plan.slots.length;
      // And after the cut, for the spread case above.
      if (pageCount > MAX_PAGES) {
        throw new IngestError(
          "TOO_MANY_PAGES",
          `This PDF works out to ${pageCount} book pages — the limit is ${MAX_PAGES}.`,
        );
      }
      const revision = revisionToken();

      /*
       * An authored contents list wins over the PDF's own outline, and is used as
       * written: its page numbers are book pages already. The extracted one is not —
       * it points at PDF pages, which are not book pages once a spread has been cut in
       * two — so that one is remapped through the plan.
       *
       * Clamped either way. A list written before the document was replaced can point
       * past the end of the new one, and a contents entry that turns to nothing is
       * worse than one that is missing.
       */
      const toc = clampToc(
        options.toc ?? remapToc(extractToc(doc, sheetCount), plan.from),
        pageCount,
      );
      const pages: Page[] = [];
      const textPages: TextSpan[][] = [];

      for (let index = 0; index < pageCount; index++) {
        const { page, text } = await this.renderPage(
          doc,
          storage,
          bookId,
          index,
          plan,
          revision,
        );
        // Authored overlays are merged in here rather than extracted, so a
        // re-render — replacing the PDF, retrying a failed job — keeps them.
        const authored = options.overlays?.[String(index)];
        pages.push(authored && authored.length > 0 ? { ...page, overlays: authored } : page);
        textPages.push(text);
        options.onProgress?.(index + 1, pageCount);
      }

      // A scanned PDF with no text layer gets no file at all, so the viewer can
      // disable search rather than fetch an empty document.
      const hasText = textPages.some((spans) => spans.length > 0);
      if (hasText) {
        const layer: TextLayer = { version: MANIFEST_VERSION, pages: textPages };
        await storage.put({
          key: keys.text(bookId),
          body: new TextEncoder().encode(JSON.stringify(layer)),
          contentType: "application/json",
          cacheControl: IMMUTABLE,
        });
      }

      if (options.includeSource) {
        await storage.put({
          key: keys.source(bookId),
          body: source,
          contentType: "application/pdf",
          cacheControl: IMMUTABLE,
        });
      }

      /*
       * The theme, with the controls resolved separately.
       *
       * `controls` is an object inside the theme, so the spread above replaces it
       * wholesale — a book whose stored theme was written before a flag existed
       * would otherwise come back missing that key entirely. Resolved in three
       * layers, narrowest last: the contract's defaults, then this install's
       * `DEFAULT_DOWNLOAD`, then whatever the owner actually set.
       */
      const controls: ViewerControls = {
        ...DEFAULT_CONTROLS,
        download: sourceDownloadDefault(),
        ...(options.theme?.controls ?? {}),
      };
      const theme: Theme = { ...DEFAULT_THEME, ...options.theme, controls };

      const manifest: Manifest = {
        version: MANIFEST_VERSION,
        id: bookId,
        title: options.title ?? doc.getMetaData("info:Title") ?? null,
        subtitle: options.subtitle ?? null,
        pageCount,
        pages,
        toc,
        revision,
        theme,
        /*
         * Named only when the owner offers it.
         *
         * The control used to hide a button while the manifest went on publishing
         * the URL next to it, so "downloads off" meant "the link is one JSON fetch
         * away" — the manifest is a public document for an open book. The source is
         * still *stored* either way, because re-rendering and replacing both read it
         * back; what the control decides is whether anything hands it out.
         */
        pdfUrl: options.includeSource && controls.download ? storage.url(keys.source(bookId)) : null,
        textUrl: hasText ? storage.url(keys.text(bookId)) : null,
        createdAt: new Date().toISOString(),
      };

      await storage.put({
        key: keys.manifest(bookId),
        body: new TextEncoder().encode(JSON.stringify(manifest)),
        contentType: "application/json",
        // The manifest carries theme settings, which are editable after
        // publish — so unlike the page images it must stay revalidatable.
        cacheControl: "public, max-age=60",
      });

      return manifest;
    } finally {
      doc.destroy();
    }
  }

  private async renderPage(
    doc: mupdf.Document,
    storage: Storage,
    bookId: string,
    index: number,
    plan: Plan,
    revision: string,
  ): Promise<{ page: Page; text: TextSpan[] }> {
    const slot = plan.slots[index];
    const page = doc.loadPage(slot.pdf);

    try {
      const sheet = page.getBounds() as PageBounds;
      // The part of the sheet this book page covers — the whole thing, or one half of a
      // spread. Everything downstream measures against this rather than the sheet, which
      // is what puts a cut page's text and links in the right places.
      const bounds = halfBounds(sheet, slot.half);
      const [x0, y0, x1, y1] = bounds;
      const width = x1 - x0;
      const height = y1 - y0;

      const master = await rasterise(page, sheet[2] - sheet[0], sheet[3] - sheet[1], width);
      const { variants, lqip } = await encodeSlot(master, slot.half);

      await Promise.all(
        VARIANTS.map((variant) =>
          storage.put({
            key: keys.page(bookId, index, variant),
            body: variants[variant],
            contentType: "image/webp",
            cacheControl: IMMUTABLE,
          }),
        ),
      );

      /*
       * Stamped with this render's token. The key is unchanged — the same object is
       * overwritten — but the URL is new, so a reader holding the previous render's images
       * in cache fetches these instead of keeping those for a year.
       *
       * Walked from `VARIANTS` for the same reason that list is derived: a variant uploaded
       * just above but not named here would exist in storage and not in the manifest. Typed
       * as the produced set rather than as `PageImages`, which also admits the `zoom` nothing
       * produces — widening here would let a missing upload pass unnoticed.
       */
      const images = {} as Record<Variant, string>;
      for (const variant of VARIANTS) {
        images[variant] = stamp(storage.url(keys.page(bookId, index, variant)), revision);
      }

      return {
        page: {
          index,
          width,
          height,
          images,
          lqip,
          // Link targets come back as PDF page numbers and have to be moved into book
          // pages, or every internal jump in a cut document lands short.
          links: remapLinks(extractLinks(doc, page, bounds, doc.countPages()), plan.from),
        },
        text: extractText(page, bounds),
      };
    } finally {
      page.destroy();
    }
  }
}

/** Every sheet's size, for planning. Cheap: bounds without rasterising anything. */
function measure(doc: mupdf.Document, sheetCount: number): Size[] {
  const sizes: Size[] = [];
  for (let index = 0; index < sheetCount; index++) {
    const page = doc.loadPage(index);
    try {
      const [x0, y0, x1, y1] = page.getBounds() as PageBounds;
      sizes.push({ width: x1 - x0, height: y1 - y0 });
    } finally {
      page.destroy();
    }
  }
  return sizes;
}

const remapLinks = (links: LinkAnnotation[], from: number[]): LinkAnnotation[] =>
  links.map((link) =>
    link.target.type === "page"
      ? { ...link, target: { type: "page", page: from[link.target.page] ?? link.target.page } }
      : link,
  );

/** Keep every entry inside the book, however the book changed underneath it. */
const clampToc = (entries: TocEntry[], pageCount: number): TocEntry[] =>
  entries.map((entry) => ({
    ...entry,
    page: Math.min(Math.max(entry.page, 0), Math.max(0, pageCount - 1)),
    ...(entry.children ? { children: clampToc(entry.children, pageCount) } : {}),
  }));

const remapToc = (entries: TocEntry[], from: number[]): TocEntry[] =>
  entries.map((entry) => ({
    ...entry,
    page: from[entry.page] ?? entry.page,
    ...(entry.children ? { children: remapToc(entry.children, from) } : {}),
  }));

export type IngestErrorCode =
  | "PASSWORD_PROTECTED"
  | "EMPTY"
  | "UNREADABLE"
  /** Refused before rendering: more pages than one job may spend the worker on. */
  | "TOO_MANY_PAGES";

export class IngestError extends Error {
  readonly code: IngestErrorCode;

  constructor(code: IngestErrorCode, message: string) {
    super(message);
    this.name = "IngestError";
    this.code = code;
  }
}
