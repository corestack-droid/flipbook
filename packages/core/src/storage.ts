/**
 * Storage adapter. Local filesystem in dev, R2/S3 in production — the pipeline
 * never knows which.
 */

import type { PageImages } from "./manifest.js";

export interface StoredObject {
  key: string;
  body: Uint8Array;
  contentType: string;
  /** Cache-Control. Rendered pages are immutable and content-addressed. */
  cacheControl?: string;
}

export interface Storage {
  put(object: StoredObject): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  /**
   * Does this key exist, without reading it?
   *
   * `get` is the wrong question when the answer is only yes or no: the source PDF
   * is up to 128 MB, and "is there still a file to offer?" is asked whenever an
   * owner toggles the download control. One HEAD against the bucket, or one
   * `stat`, instead of pulling the document through the app to throw it away.
   */
  head(key: string): Promise<boolean>;
  /** Resolvable URL for a stored key — the bucket's, or this app's own gate. */
  url(key: string): string;
  delete(prefix: string): Promise<void>;
}

/**
 * Immutable assets — safe to cache forever.
 *
 * "Immutable" is a promise about a *URL*, not about a key, and that distinction cost a
 * whole re-render once. Page keys are stable across renders — `pages/0014.screen.webp`
 * is the same key before and after — so replacing a book's PDF, or re-rendering it after
 * a change to ingest, left every reader who had already opened it holding year-old
 * images at unchanged URLs. On disk the new pages were correct; nobody could see them.
 *
 * Keys stay stable on purpose: a re-render overwrites in place and leaves no orphans
 * behind, and several places rebuild a key from (book, index, variant) rather than
 * carrying a URL around. What changes per render is the URL, via `stamp` below.
 */
export const IMMUTABLE = "public, max-age=31536000, immutable";

/**
 * Mark a URL as belonging to one particular render.
 *
 * A cache keys on the whole URL, so a new token is a new resource and the old one is
 * simply never asked for again. Applied where URLs are *built* — the manifest, the
 * shelf's cover thumbnails — rather than where keys are built.
 */
export const stamp = (url: string, revision: string | number | null | undefined): string => {
  if (revision === null || revision === undefined || revision === "") return url;
  const token = encodeURIComponent(String(revision));
  return `${url}${url.includes("?") ? "&" : "?"}v=${token}`;
};

/** A short token identifying one render, for `stamp`. */
export const revisionToken = (at: Date = new Date()): string =>
  Math.floor(at.getTime() / 1000).toString(36);

/**
 * Every variant a page image can be addressed by — the one list anything that
 * enumerates them must be built from.
 *
 * It exists because two hand-written lists drifted apart and opened a hole. A
 * protected book's manifest rewrote `thumb`, `screen` and `zoom` to the
 * password-checking proxy, and the proxy's own allowlist named the same three, so
 * `compact` — added later, and 960px of perfectly legible page — was handed to
 * readers as a canonical storage URL that no gate covers. Both lists had been
 * kept current for a variant that was removed and never updated for the one that
 * was added, which is what a hand-written list does eventually.
 *
 * `GATED` is typed `Record<keyof PageImages, true>`, so a variant added to the
 * manifest contract does not compile until it is named here — and naming it here
 * is what puts it in every gate. The drift is a build error instead of a
 * disclosure.
 *
 * Deliberately wider than what the renderer produces (see `VARIANT_WIDTH`).
 * `zoom` is no longer rendered and nothing in storage has one, but `PageImages`
 * still declares it and the viewer still reads it as its magnification fallback,
 * so a manifest may legitimately name it — and a gate narrower than the contract
 * is the same hole again. It leaves both gates on the day the field leaves
 * `PageImages`, with neither gate edited.
 */
const GATED: Record<keyof PageImages, true> = {
  thumb: true,
  compact: true,
  screen: true,
  zoom: true,
};

export type PageVariant = keyof PageImages;

export const PAGE_VARIANTS = Object.keys(GATED) as readonly PageVariant[];

export const keys = {
  source: (bookId: string) => `books/${bookId}/source.pdf`,
  manifest: (bookId: string) => `books/${bookId}/manifest.json`,
  text: (bookId: string) => `books/${bookId}/text.json`,
  /** Any variant the contract allows, produced or legacy — see `PAGE_VARIANTS`. */
  page: (bookId: string, index: number, variant: PageVariant) =>
    `books/${bookId}/pages/${String(index).padStart(4, "0")}.${variant}.webp`,
  /**
   * A book's own logo, keyed by a hash of its bytes.
   *
   * The hash is what makes replacing one work. Assets are served immutable and
   * cached for a year, so a fixed `logo.webp` would keep showing the old image
   * long after someone uploaded a new one.
   */
  logo: (bookId: string, hash: string) => `books/${bookId}/logo-${hash}.webp`,
};
