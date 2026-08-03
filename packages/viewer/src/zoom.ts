import type { Manifest, Page } from "@flipbook/core";

/**
 * Vector zoom, via PDF.js.
 *
 * Rasterised pages are perfect for reading and hopeless for magnification —
 * they cap at whatever width ingest chose. Rather than store a second, larger
 * render of every page (measured at 68% of all image storage), magnification
 * re-renders the source PDF at the exact scale asked for.
 *
 * PDF.js is ~470KB and never enters the main bundle. It is fetched the first
 * time someone zooms, so readers who never zoom never pay for it.
 */

/** Minimal surface of the bits of PDF.js we touch. */
interface PdfPageProxy {
  getViewport(options: { scale: number }): { width: number; height: number };
  render(options: {
    canvasContext: CanvasRenderingContext2D;
    viewport: { width: number; height: number };
  }): { promise: Promise<void>; cancel(): void };
  cleanup(): void;
}

interface PdfDocumentProxy {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageProxy>;
  destroy(): Promise<void>;
}

interface PdfJsModule {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(src: string | { url: string }): { promise: Promise<PdfDocumentProxy> };
}

declare global {
  interface Window {
    pdfjsLib?: PdfJsModule;
  }
}

/** Where the app serves pdfjs-dist from. Same origin — embeds have a strict CSP. */
const PDFJS_BASE = "/viewer/pdf";

/** Beyond this the canvas gets large enough to matter on phones. */
const MAX_CANVAS_PIXELS = 16_000_000;

export class VectorZoom {
  #manifest: Manifest;
  #module: Promise<PdfJsModule> | null = null;
  #document: Promise<PdfDocumentProxy> | null = null;
  #renders = new Map<number, { cancel(): void }>();

  constructor(manifest: Manifest) {
    this.#manifest = manifest;
  }

  /** Vector zoom needs the source document; without it we fall back to images. */
  get available(): boolean {
    return Boolean(this.#manifest.pdfUrl);
  }

  async #load(): Promise<PdfJsModule> {
    this.#module ??= (async () => {
      if (window.pdfjsLib) return window.pdfjsLib;

      // Loaded as a module script rather than bundled, so the 470KB stays out
      // of the critical path entirely.
      const module = (await import(
        /* @vite-ignore */ `${PDFJS_BASE}/pdf.min.mjs`
      )) as unknown as PdfJsModule;

      module.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}/pdf.worker.min.mjs`;
      window.pdfjsLib = module;
      return module;
    })();
    return this.#module;
  }

  async #open(): Promise<PdfDocumentProxy> {
    this.#document ??= (async () => {
      const pdfjs = await this.#load();
      return pdfjs.getDocument({ url: this.#manifest.pdfUrl! }).promise;
    })();
    return this.#document;
  }

  /**
   * Render `page` into `canvas` at `scale`× its natural size.
   *
   * Returns false when vector zoom is unavailable or fails, so the caller can
   * keep showing the rasterised page rather than a blank canvas.
   */
  async render(page: Page, canvas: HTMLCanvasElement, scale: number): Promise<boolean> {
    if (!this.available) return false;

    // A page re-rendering at a new scale must abandon the previous pass, or
    // slow renders land after fast ones and the canvas shows a stale scale.
    this.#renders.get(page.index)?.cancel();
    this.#renders.delete(page.index);

    try {
      const document = await this.#open();
      if (page.index >= document.numPages) return false;

      const pdfPage = await document.getPage(page.index + 1);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = pdfPage.getViewport({ scale: scale * dpr });

      const pixels = viewport.width * viewport.height;
      const capped =
        pixels > MAX_CANVAS_PIXELS
          ? pdfPage.getViewport({
              scale: scale * dpr * Math.sqrt(MAX_CANVAS_PIXELS / pixels),
            })
          : viewport;

      canvas.width = Math.floor(capped.width);
      canvas.height = Math.floor(capped.height);
      const context = canvas.getContext("2d");
      if (!context) return false;

      const task = pdfPage.render({ canvasContext: context, viewport: capped });
      this.#renders.set(page.index, task);
      await task.promise;
      this.#renders.delete(page.index);
      pdfPage.cleanup();
      return true;
    } catch {
      // Cancelled renders land here too; either way the raster page stays up.
      this.#renders.delete(page.index);
      return false;
    }
  }

  destroy(): void {
    for (const task of this.#renders.values()) task.cancel();
    this.#renders.clear();
    void this.#document?.then((d) => d.destroy()).catch(() => {});
    this.#document = null;
  }
}
