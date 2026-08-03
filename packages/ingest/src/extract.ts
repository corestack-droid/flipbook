/**
 * Structure extraction: text, links and outline.
 *
 * The whole reason we run our own ingest rather than shipping page images is
 * that a PDF already knows its own text, links and table of contents. Throwing
 * that away and rasterising to pictures is what makes most flipbooks
 * unsearchable and invisible to screen readers (SPEC.md §2).
 */

import type * as mupdfns from "mupdf";
import type { LinkAnnotation, NormRect, TextSpan, TocEntry } from "@flipbook/core";

/** MuPDF page bounds: [x0, y0, x1, y1] in points, y increasing downward. */
export type PageBounds = [number, number, number, number];

/**
 * MuPDF declares `OutlineItem` but does not export it, so mirror the shape
 * rather than reaching into the module's internals.
 */
interface OutlineItem {
  title: string | undefined;
  uri: string | undefined;
  open: boolean;
  down?: OutlineItem[];
  page?: number;
}

/** Structured-text JSON as emitted by StructuredText.asJSON(). */
interface StextBBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface StextLine {
  bbox: StextBBox;
  text?: string;
}

interface StextBlock {
  type: string;
  bbox: StextBBox;
  lines?: StextLine[];
}

interface StextPage {
  blocks?: StextBlock[];
}

/**
 * Keep what belongs on this page, and trim what hangs off it.
 *
 * Only ever does anything when the bounds are half a sheet: a spread's structured text
 * and links cover the whole sheet, so the half that belongs to the other leaf normalises
 * to coordinates outside 0–1 and has to be dropped, or every leaf would carry the entire
 * spread's text and both leaves would answer the same search.
 *
 * Which half a box belongs to is decided by its centre, so a headline that crosses the
 * fold lands on the page holding most of it rather than on both or neither.
 */
function within(rect: NormRect): NormRect | null {
  const [x, y, w, h] = rect;
  const centre = x + w / 2;
  if (centre < 0 || centre > 1) return null;
  const left = Math.max(0, x);
  const width = Math.min(1, x + w) - left;
  // Below a thousandth of the page there is nothing to select or click.
  return width > 0.001 ? [left, y, width, h] : null;
}

function normaliser(bounds: PageBounds) {
  const [x0, y0, x1, y1] = bounds;
  const width = x1 - x0;
  const height = y1 - y0;
  // A zero-extent page is malformed but does occur in the wild; refusing to
  // divide by zero keeps one bad page from failing the whole book.
  const safeW = width || 1;
  const safeH = height || 1;
  return {
    width,
    height,
    /** From a {x,y,w,h} box in page points. */
    fromBox(box: StextBBox): NormRect {
      return [
        (box.x - x0) / safeW,
        (box.y - y0) / safeH,
        box.w / safeW,
        box.h / safeH,
      ];
    },
    /** From a [x0,y0,x1,y1] rect in page points. */
    fromRect(rect: number[]): NormRect {
      const [rx0, ry0, rx1, ry1] = rect as PageBounds;
      return [
        (rx0 - x0) / safeW,
        (ry0 - y0) / safeH,
        (rx1 - rx0) / safeW,
        (ry1 - ry0) / safeH,
      ];
    },
  };
}

/**
 * One span per text line. Blocks are too coarse for selection and per-glyph is
 * far too heavy to ship in a manifest; lines are what the viewer actually
 * highlights.
 */
export function extractText(
  page: mupdfns.Page,
  bounds: PageBounds,
): TextSpan[] {
  const norm = normaliser(bounds);
  const stext = page.toStructuredText("preserve-whitespace");
  try {
    const parsed = JSON.parse(stext.asJSON()) as StextPage;
    const spans: TextSpan[] = [];
    for (const block of parsed.blocks ?? []) {
      if (block.type !== "text") continue;
      for (const line of block.lines ?? []) {
        const text = line.text?.trim();
        if (!text) continue;
        const rect = within(norm.fromBox(line.bbox));
        if (rect) spans.push({ rect, text });
      }
    }
    return spans;
  } finally {
    stext.destroy();
  }
}

export function extractLinks(
  doc: mupdfns.Document,
  page: mupdfns.Page,
  bounds: PageBounds,
  pageCount: number,
): LinkAnnotation[] {
  const norm = normaliser(bounds);
  const annotations: LinkAnnotation[] = [];

  for (const link of page.getLinks()) {
    const rect = within(norm.fromRect(link.getBounds()));
    if (!rect) continue;
    if (link.isExternal()) {
      const url = link.getURI();
      if (url) annotations.push({ rect, target: { type: "url", url } });
      continue;
    }
    // Internal jump — resolve the destination to a page index so the viewer
    // can turn to it without understanding PDF link URIs.
    const target = doc.resolveLink(link);
    if (target >= 0 && target < pageCount) {
      annotations.push({ rect, target: { type: "page", page: target } });
    }
  }

  return annotations;
}

export function extractToc(
  doc: mupdfns.Document,
  pageCount: number,
): TocEntry[] {
  const outline = doc.loadOutline();
  if (!outline) return [];

  const convert = (items: OutlineItem[]): TocEntry[] => {
    const entries: TocEntry[] = [];
    for (const item of items) {
      const title = item.title?.trim();
      if (!title) continue;

      // `page` is populated for most documents; fall back to resolving the URI
      // for those where MuPDF leaves it undefined.
      let page = item.page;
      if (page === undefined && item.uri) {
        const resolved = doc.resolveLink(item.uri);
        if (resolved >= 0) page = resolved;
      }
      if (page === undefined || page < 0 || page >= pageCount) continue;

      const children = item.down ? convert(item.down) : undefined;
      entries.push({
        title,
        page,
        ...(children && children.length > 0 ? { children } : {}),
      });
    }
    return entries;
  };

  return convert(outline);
}
