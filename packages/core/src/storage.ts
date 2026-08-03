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

/** Immutable assets — safe to cache forever, keys include the book id. */
export const IMMUTABLE = "public, max-age=31536000, immutable";

export const keys = {
  source: (bookId: string) => `books/${bookId}/source.pdf`,
  manifest: (bookId: string) => `books/${bookId}/manifest.json`,
  text: (bookId: string) => `books/${bookId}/text.json`,
  page: (bookId: string, index: number, variant: "thumb" | "screen" | "zoom") =>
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
