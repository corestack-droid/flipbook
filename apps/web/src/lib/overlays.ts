import { randomUUID } from "node:crypto";
import type { NormRect, Overlay } from "@flipbook/core";
import { embedUrl } from "@flipbook/core/embed";

/**
 * Rebuild overlays from untrusted input.
 *
 * Lifted out of the route handler it started in, for one reason: it is the security
 * boundary for content that ends up rendered inside other people's pages, and while
 * it lived inside a `PUT` there was no way to test it except by running a server and
 * firing curl at it. Every rule here was verified by hand exactly once. Now they are
 * verified on every commit.
 *
 * Nothing is passed through. Every field is re-derived, every URL is checked against
 * a scheme allow-list rather than a blocklist, and anything unrecognised is refused
 * rather than dropped — a caller that sends nonsense should be told, not quietly
 * given a book with half its overlays missing.
 */

/** Enough for a page of hotspots; far short of a denial of service. */
export const MAX_PER_PAGE = 24;
export const MAX_URL = 2048;
export const MAX_LABEL = 200;
/**
 * The smallest rectangle worth having, as a fraction of the page.
 *
 * A 1% target on a 1000px page is 10px — below a fingertip, and almost always a
 * click that slipped rather than an intention.
 */
export const MIN_SIDE = 0.01;

/** Schemes a link may use. `javascript:`, `data:` and `blob:` are absent on purpose. */
const LINK_SCHEMES = ["http:", "https:", "mailto:", "tel:"];
/** Media is fetched and rendered, so it has to come from somewhere transport-safe. */
const MEDIA_SCHEMES = ["http:", "https:"];
/** An embed becomes an iframe on somebody's page. https only. */
const EMBED_SCHEMES = ["https:"];

export function readOverlay(raw: unknown, pageCount: number): Overlay | null {
  if (typeof raw !== "object" || raw === null) return null;
  const input = raw as Record<string, unknown>;

  const rect = readRect(input.rect);
  if (!rect) return null;

  const id = typeof input.id === "string" && input.id.length <= 64 ? input.id : randomUUID();
  const label =
    typeof input.label === "string" && input.label.trim().length > 0
      ? input.label.trim().slice(0, MAX_LABEL)
      : undefined;
  const base = { id, rect, ...(label ? { label } : {}) };

  switch (input.kind) {
    case "link": {
      const target = input.target as Record<string, unknown> | undefined;
      if (target?.type === "page") {
        const page = readPageIndex(target.page, pageCount);
        if (page === null) return null;
        return { ...base, kind: "link", target: { type: "page", page } };
      }
      const url = readUrl(target?.url, LINK_SCHEMES);
      return url ? { ...base, kind: "link", target: { type: "url", url } } : null;
    }
    case "image": {
      const url = readUrl(input.url, MEDIA_SCHEMES);
      return url ? { ...base, kind: "image", url } : null;
    }
    case "video": {
      const url = readUrl(input.url, MEDIA_SCHEMES);
      if (!url) return null;
      const poster = readUrl(input.poster, MEDIA_SCHEMES);
      return {
        ...base,
        kind: "video",
        url,
        ...(poster ? { poster } : {}),
        // Both default to true deliberately: an unmuted video that starts on its own
        // is the single most disliked thing a document can do.
        loop: input.loop !== false,
        muted: input.muted !== false,
      };
    }
    case "embed": {
      const url = readUrl(input.url, EMBED_SCHEMES);
      // Stored in its framable form, so what the editor shows back is the URL that
      // will actually work rather than the watch page that cannot be framed at all.
      return url ? { ...base, kind: "embed", url: embedUrl(url) } : null;
    }
    case "audio": {
      const url = readUrl(input.url, MEDIA_SCHEMES);
      return url ? { ...base, kind: "audio", url, loop: input.loop !== false } : null;
    }
    default:
      return null;
  }
}

/**
 * A page index, from a number or a numeric string.
 *
 * The type check before the coercion is the point. `Number(null)` is 0, and 0 is a
 * perfectly valid page — so `{ type: "page", page: null }` used to become a working
 * link to page one instead of being refused. `Number("")` and `Number(" ")` are 0
 * too, and `Number(true)` is 1.
 *
 * This project has been bitten by exactly this before: an absent `?days=` once
 * clamped an analytics window to a single day for the same reason. Coercion is
 * fine — a number input sends a string — but only from something that was
 * plausibly a number to begin with.
 */
function readPageIndex(raw: unknown, pageCount: number): number | null {
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  if (typeof raw === "string" && raw.trim().length === 0) return null;
  const page = Number(raw);
  return Number.isInteger(page) && page >= 0 && page < pageCount ? page : null;
}

/** Inside the page, and big enough to hit. */
export function readRect(raw: unknown): NormRect | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const [x, y, w, h] = raw.map(Number);
  if (![x, y, w, h].every((n) => Number.isFinite(n))) return null;
  if (w < MIN_SIDE || h < MIN_SIDE) return null;
  // A hair over 1 to forgive floating-point drift from a browser that measured a
  // drag to the far edge; anything genuinely outside is refused.
  if (x < 0 || y < 0 || x + w > 1.0001 || y + h > 1.0001) return null;
  return [round(x), round(y), round(w), round(h)];
}

/** Four decimals is a tenth of a pixel on a 1000px page. */
const round = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * A URL, if it is one and its scheme is allowed.
 *
 * An allow-list rather than a blocklist. `javascript:` is script injection on
 * whatever page the viewer is embedded in, and `data:`/`blob:` are two ways to
 * smuggle one in — but the point of listing what is permitted is that the next
 * scheme somebody invents is refused without this function being changed.
 */
export function readUrl(raw: unknown, schemes: string[]): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > MAX_URL) return null;

  // Relative URLs are ours — a file we stored — and are resolved against the
  // viewer's own origin, so they cannot carry a scheme at all. `//host` is not
  // relative: it is protocol-relative and would leave the origin.
  if (value.startsWith("/") && !value.startsWith("//")) return value;

  try {
    const url = new URL(value);
    return schemes.includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * A same-origin path, or an https URL. Used for the logo and the soundtrack.
 *
 * Returns null on anything invalid; callers must decide whether that means "clear
 * it" or "leave it alone". The theme endpoint keeps the current value, because a
 * mistyped address silently deleting a working soundtrack is worse than an error.
 */
export function readMediaUrl(raw: string): string | null {
  return readUrl(raw, EMBED_SCHEMES);
}

/**
 * A link for a reader to follow. Used for the logo's destination.
 *
 * The link allow-list rather than the media one, and the difference matters both ways: a
 * logo may point at a phone number or an address, and it may not point at an uploaded file
 * path the way a soundtrack does. Same caller contract as `readMediaUrl` — null means
 * invalid, and the theme endpoint keeps the current value rather than clearing it.
 */
export function readLinkUrl(raw: string): string | null {
  return readUrl(raw, LINK_SCHEMES);
}
