/**
 * Storage adapter. Local filesystem in dev, R2/S3 in production — the pipeline
 * never knows which.
 */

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
  /** Publicly resolvable URL for a stored key. */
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

export const keys = {
  source: (bookId: string) => `books/${bookId}/source.pdf`,
  manifest: (bookId: string) => `books/${bookId}/manifest.json`,
  text: (bookId: string) => `books/${bookId}/text.json`,
  /**
   * `zoom` is no longer produced — see VARIANT_WIDTH — but stays spellable so a
   * book rendered before it was dropped can still have its objects addressed.
   */
  page: (
    bookId: string,
    index: number,
    variant: "thumb" | "compact" | "screen" | "zoom",
  ) => `books/${bookId}/pages/${String(index).padStart(4, "0")}.${variant}.webp`,
  /**
   * A book's own logo, keyed by a hash of its bytes.
   *
   * The hash is what makes replacing one work. Assets are served immutable and
   * cached for a year, so a fixed `logo.webp` would keep showing the old image
   * long after someone uploaded a new one.
   */
  logo: (bookId: string, hash: string) => `books/${bookId}/logo-${hash}.webp`,
};
