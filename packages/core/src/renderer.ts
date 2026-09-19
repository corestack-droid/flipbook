/**
 * Renderer adapter.
 *
 * Everything upstream depends on this interface, never on MuPDF directly. That
 * is the whole point: swapping the engine — or temporarily delegating to a
 * third-party conversion API — stays a one-file change. See SPEC.md §3.
 */

import type { Manifest, OverlayMap, Theme, TocEntry } from "./manifest.js";
import type { Storage } from "./storage.js";

export interface RenderOptions {
  bookId: string;
  title?: string | null;
  subtitle?: string | null;
  theme?: Partial<Theme>;
  /**
   * Authored overlays to merge onto the rendered pages.
   *
   * Passed in rather than derived, because they belong to the book and not to the
   * document — that is what lets them survive replacing the PDF, the same way the
   * theme does.
   */
  overlays?: OverlayMap;
  /**
   * A contents list written by the owner, used instead of the PDF's outline.
   *
   * Its page numbers are book pages and are taken as given — unlike the extracted
   * outline, which is remapped from PDF pages because a spread becomes two leaves.
   * Somebody who typed "42" meant page 42 of the book they are looking at.
   */
  toc?: TocEntry[];
  /**
   * Whether to keep the source PDF in storage alongside the pages.
   *
   * Storing it and offering it are different questions: re-rendering and
   * replacing both read it back, so the worker always stores it, while
   * `theme.controls.download` decides whether the manifest names it.
   */
  includeSource?: boolean;
  onProgress?: (done: number, total: number) => void;
}

export interface Renderer {
  /**
   * Rasterise and extract, writing every asset through `storage`, and return
   * the finished manifest. Implementations must be safe to re-run for the same
   * bookId — keys are deterministic, so a retry overwrites rather than
   * duplicates.
   */
  render(
    source: Uint8Array,
    storage: Storage,
    options: RenderOptions,
  ): Promise<Manifest>;
}

/**
 * Long edge in pixels for each rasterised variant.
 *
 * There is deliberately no `zoom` size: magnification re-renders the source PDF
 * client-side instead. Measured on a 15-page document, the 3000px variant was
 * 6.7MB of 9.9MB — 68% of all image storage — to produce something a vector
 * re-render does better.
 *
 * `compact` exists because decode cost is set by the size decoded, not the size
 * painted, and the gap between those was being paid on every turn. Measured on a
 * 1440x900 window at 2x: a page paints at 858x1214 device pixels and `screen` is
 * 1600x2265, so 3.6 megapixels were decoded to show 1.0 — and because Chromium
 * keys its decode cache on the target size, the decode primed at rest was for a
 * size nothing ever painted, and six decodes totalling 22-27ms ran inside the
 * turn regardless. At 960 the same page decodes 1.3 megapixels.
 *
 * Sized to land just above a 1x page on a large window, so it is the honest pick
 * for a non-Retina display and never the pick for a Retina one — see the `sizes`
 * attribute in the viewer, which reports the painted width the book's transform
 * actually produces rather than the width the layout claims.
 */
export const VARIANT_WIDTH = {
  thumb: 200,
  compact: 960,
  screen: 1600,
} as const;

export type Variant = keyof typeof VARIANT_WIDTH;
