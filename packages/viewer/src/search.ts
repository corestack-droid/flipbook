import type { Manifest, TextLayer, TextSpan } from "@flipbook/core";

export interface SearchHit {
  page: number;
  /** Surrounding text, for the results list. */
  excerpt: string;
}

/**
 * Lazily-loaded text layer, shared by search, selection and screen readers.
 *
 * The manifest deliberately excludes text (SPEC.md §1.2 / measured at 98% of
 * payload), so this fetch happens after first paint and never blocks it.
 */
export class TextSource {
  #pages: TextSpan[][] | null = null;
  #pending: Promise<TextSpan[][] | null> | null = null;

  constructor(private readonly manifest: Manifest) {}

  get available(): boolean {
    return this.manifest.textUrl !== null;
  }

  get loaded(): boolean {
    return this.#pages !== null;
  }

  async load(): Promise<TextSpan[][] | null> {
    if (this.#pages) return this.#pages;
    if (!this.manifest.textUrl) return null;

    this.#pending ??= (async () => {
      try {
        const response = await fetch(this.manifest.textUrl!);
        if (!response.ok) return null;
        const layer = (await response.json()) as TextLayer;
        this.#pages = layer.pages;
        return this.#pages;
      } catch {
        // Search and selection degrade to unavailable; the book still reads.
        return null;
      }
    })();

    return this.#pending;
  }

  spansFor(page: number): TextSpan[] {
    return this.#pages?.[page] ?? [];
  }

  async search(query: string, limit = 50): Promise<SearchHit[]> {
    const needle = query.trim().toLowerCase();
    if (needle.length < 2) return [];

    const pages = await this.load();
    if (!pages) return [];

    const hits: SearchHit[] = [];
    for (let page = 0; page < pages.length && hits.length < limit; page++) {
      // Join per page so a phrase spanning two lines still matches.
      const haystack = pages[page].map((s) => s.text).join(" ");
      const at = haystack.toLowerCase().indexOf(needle);
      if (at === -1) continue;
      hits.push({ page, excerpt: excerptAround(haystack, at, needle.length) });
    }
    return hits;
  }
}

function excerptAround(text: string, at: number, length: number): string {
  const start = Math.max(0, at - 40);
  const end = Math.min(text.length, at + length + 40);
  return (start > 0 ? "…" : "") + text.slice(start, end).trim() + (end < text.length ? "…" : "");
}
