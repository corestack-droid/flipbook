import * as mupdf from "mupdf";
import {
  DEFAULT_THEME,
  IMMUTABLE,
  MANIFEST_VERSION,
  keys,
  type Manifest,
  type Page,
  type RenderOptions,
  type Renderer,
  type Storage,
  type TextLayer,
  type TextSpan,
  type Variant,
} from "@flipbook/core";
import { extractLinks, extractText, extractToc, type PageBounds } from "./extract.js";
import { rasterizePage } from "./rasterize.js";

const VARIANTS: Variant[] = ["thumb", "screen"];

/**
 * MuPDF-backed renderer.
 *
 * This is the only file in the codebase that knows MuPDF exists. Everything
 * else talks to the `Renderer` interface (SPEC.md §3), so replacing the engine
 * — or delegating to a hosted conversion API — never leaves this module.
 */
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

      const pageCount = doc.countPages();
      if (pageCount === 0) {
        throw new IngestError("EMPTY", "This PDF has no pages.");
      }

      const toc = extractToc(doc, pageCount);
      const pages: Page[] = [];
      const textPages: TextSpan[][] = [];

      for (let index = 0; index < pageCount; index++) {
        const { page, text } = await this.renderPage(
          doc,
          storage,
          bookId,
          index,
          pageCount,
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

      const manifest: Manifest = {
        version: MANIFEST_VERSION,
        id: bookId,
        title: options.title ?? doc.getMetaData("info:Title") ?? null,
        subtitle: options.subtitle ?? null,
        pageCount,
        pages,
        toc,
        theme: { ...DEFAULT_THEME, ...options.theme },
        pdfUrl: options.includeSource ? storage.url(keys.source(bookId)) : null,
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
    pageCount: number,
  ): Promise<{ page: Page; text: TextSpan[] }> {
    const page = doc.loadPage(index);

    try {
      const bounds = page.getBounds() as PageBounds;
      const [x0, y0, x1, y1] = bounds;
      const width = x1 - x0;
      const height = y1 - y0;

      const { variants, lqip } = await rasterizePage(page, width, height);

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

      return {
        page: {
          index,
          width,
          height,
          images: {
            thumb: storage.url(keys.page(bookId, index, "thumb")),
            screen: storage.url(keys.page(bookId, index, "screen")),
          },
          lqip,
          links: extractLinks(doc, page, bounds, pageCount),
        },
        text: extractText(page, bounds),
      };
    } finally {
      page.destroy();
    }
  }
}

export type IngestErrorCode = "PASSWORD_PROTECTED" | "EMPTY" | "UNREADABLE";

export class IngestError extends Error {
  readonly code: IngestErrorCode;

  constructor(code: IngestErrorCode, message: string) {
    super(message);
    this.name = "IngestError";
    this.code = code;
  }
}
