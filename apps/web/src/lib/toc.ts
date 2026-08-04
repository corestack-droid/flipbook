import type { TocEntry } from "@flipbook/core";

/**
 * Rebuild a contents list from untrusted input.
 *
 * Same posture as `overlays.ts`, and for the same reason: this ends up in a manifest
 * that is rendered inside other people's pages, so nothing is passed through. Every
 * field is re-derived and anything unrecognised is refused rather than quietly dropped —
 * somebody who sends a malformed entry should be told, not handed a contents list with
 * a hole where their chapter was.
 */

/** Long enough for a chapter heading, short enough not to be a paragraph. */
export const MAX_TITLE = 200;
/**
 * A contents list is a way of finding a page, not a copy of the document.
 *
 * Past a couple of hundred entries it is faster to flick through the book, and the
 * panel that renders it becomes the slowest thing on the page.
 */
export const MAX_ENTRIES = 200;

/**
 * One entry, or null if it is not one.
 *
 * Flat: no children. Authored lists are one level deep, which is what the editor offers
 * and what a reader can scan. An extracted outline may be nested and is left alone until
 * somebody edits it, at which point it is flattened — losing a level of hierarchy is a
 * smaller cost than an editor nobody can operate.
 */
export function readTocEntry(raw: unknown, pageCount: number): TocEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const input = raw as Record<string, unknown>;

  const title = typeof input.title === "string" ? input.title.trim() : "";
  // An untitled entry is a row somebody started and abandoned, not a contents line.
  if (title.length === 0) return null;

  const page = readPage(input.page, pageCount);
  if (page === null) return null;

  return { title: title.slice(0, MAX_TITLE), page };
}

/**
 * A page index, from a number or a numeric string.
 *
 * The type check before the coercion is the point, and this codebase has been bitten by
 * its absence twice — `Number(null)` is 0, and 0 is a perfectly good page, so a missing
 * page would become a contents entry pointing at the cover.
 */
function readPage(raw: unknown, pageCount: number): number | null {
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  if (typeof raw === "string" && raw.trim().length === 0) return null;
  const page = Number(raw);
  return Number.isInteger(page) && page >= 0 && page < pageCount ? page : null;
}

/**
 * The whole list.
 *
 * Returns null when any entry is unusable, so a bad request fails as a request rather
 * than silently saving a shorter list than was sent.
 */
export function readToc(raw: unknown, pageCount: number): TocEntry[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length > MAX_ENTRIES) return null;

  const entries: TocEntry[] = [];
  for (const item of raw) {
    const entry = readTocEntry(item, pageCount);
    if (!entry) return null;
    entries.push(entry);
  }
  return entries;
}

/** Flatten a nested outline for editing, keeping reading order. */
export function flatten(entries: TocEntry[]): TocEntry[] {
  const out: TocEntry[] = [];
  const walk = (list: TocEntry[]) => {
    for (const entry of list) {
      out.push({ title: entry.title, page: entry.page });
      if (entry.children) walk(entry.children);
    }
  };
  walk(entries);
  return out.slice(0, MAX_ENTRIES);
}
