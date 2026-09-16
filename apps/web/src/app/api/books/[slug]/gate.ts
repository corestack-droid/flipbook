import { PAGE_VARIANTS, keys, type Manifest, type Page, type PageImages } from "@flipbook/core";

/**
 * Both halves of a protected book's gate, in one file and built from one list.
 *
 * A password on a book is only real if the document is behind it too, and that
 * takes two lists agreeing: the manifest has to rewrite every asset URL to the
 * proxy, and the proxy has to serve every key the manifest now points at. When
 * they disagreed — the manifest naming `thumb`, `screen` and `zoom`, the proxy
 * allowing the same three, neither naming `compact` — a protected book handed out
 * a fully readable 960px render of every page on a canonical storage URL that no
 * gate covers. The two routes live four directories apart, which is why nobody
 * noticed; they are both served from here now for the same reason.
 *
 * Every variant comes from `PAGE_VARIANTS`, which is exhaustive over `PageImages`
 * by construction, so a variant cannot enter the contract without landing in both
 * gates, or be gated in one and not the other.
 */

/**
 * What a book's storage prefix may legitimately contain, as far as the proxy is
 * concerned.
 *
 * Anchored, with `/` only where a key really has one, so the suffix cannot carry
 * traversal or reach outside the prefix the route prepends. `manifest.json` is
 * absent on purpose: the manifest is served by its own route, which rewrites it.
 */
const ASSET_KEY = new RegExp(
  "^(?:" +
    `pages/[0-9]{4}\\.(?:${PAGE_VARIANTS.join("|")})\\.webp` +
    "|(?:logo|background)-[0-9a-f]{6,64}\\.webp" +
    "|media/[0-9a-f]{8,64}\\.(?:webp|mp4|webm|mp3|m4a|ogg|wav)" +
    "|source\\.pdf" +
    "|text\\.json" +
    ")$",
);

/** Is this key, relative to `books/<slug>/`, one the gated proxy will serve? */
export const isGatedAssetKey = (suffix: string): boolean => ASSET_KEY.test(suffix);

/**
 * Point every page image at the gated proxy.
 *
 * Taken from the URL the manifest already holds rather than rebuilt from a key, so
 * whatever it carries — including the `?v=` token identifying the render —
 * survives the trip through the gate. Rebuilding dropped the token and handed
 * protected readers a URL their cache had already answered a year ago. A URL that
 * names no key of this book's is the one case where the key is rebuilt, since
 * something has to be served and this book's own page is the only right answer.
 *
 * Anything else the object carries is copied through untouched, because it need
 * not be a URL — the manifest keeps inline data like a page's `lqip` — and this
 * knows nothing about it. What it must never do is pass an *ungated variant*
 * through, which is why the loop is over `PAGE_VARIANTS` and `PAGE_VARIANTS` is
 * exhaustive over `PageImages`.
 */
export function gatedImages(
  images: PageImages,
  slug: string,
  index: number,
  base: string,
): PageImages {
  const gated: PageImages = { ...images };
  for (const variant of PAGE_VARIANTS) {
    const url = gated[variant];
    if (!url) continue;
    const key = ownKey(url, slug) ?? keys.page(slug, index, variant).replace(`books/${slug}/`, "");
    gated[variant] = `${base}/${key}`;
  }
  return gated;
}

/**
 * The manifest a protected book's viewer is handed: the same document, with every
 * URL that resolves to this book's storage pointed at the gate instead.
 *
 * The stored manifest holds canonical storage URLs, which for a public bucket are
 * readable by anyone who has them. So the rule here is that nothing which reaches
 * the reader may still name storage — not the pages, not the source PDF, not the
 * text layer, not the theme's logo, background or soundtrack, not an overlay's
 * video. Each of those is the whole document or a piece of it, and a password that
 * guards the page and not its contents is not a password.
 */
export function gatedManifest(manifest: Manifest, slug: string): Manifest {
  const base = `/api/books/${slug}/asset`;
  const gate = (url: string | null | undefined): string | undefined => {
    const key = url ? ownKey(url, slug) : null;
    return key ? `${base}/${key}` : undefined;
  };

  const logoUrl = gate(manifest.theme?.logoUrl);
  const backgroundUrl = gate(manifest.theme?.backgroundUrl);
  const audioUrl = gate(manifest.theme?.audioUrl);

  return {
    ...manifest,
    // The logo is served by the same gate, so it needs the same rewrite —
    // otherwise a protected book shows a broken image where its logo should be.
    theme: manifest.theme
      ? {
          ...manifest.theme,
          ...(logoUrl ? { logoUrl } : {}),
          ...(backgroundUrl ? { backgroundUrl } : {}),
          ...(audioUrl ? { audioUrl } : {}),
        }
      : manifest.theme,
    // The source PDF is the whole document in one file. A protected book must not
    // hand it over on a URL that skips the gate, and `download`/`print` controls
    // are the owner's to switch off separately.
    pdfUrl: manifest.pdfUrl ? `${base}/source.pdf` : manifest.pdfUrl,
    // The text layer is the document again, in a form that copies and pastes. It
    // was the last URL here still pointing at storage — the proxy has allowed
    // `text.json` all along, so only this line was missing, and a locked book's
    // every word was one fetch away for anyone who read the manifest's shape.
    textUrl: manifest.textUrl ? `${base}/text.json` : manifest.textUrl,
    pages: manifest.pages.map(
      (page: Page): Page => ({
        ...page,
        // Overlay media sits under the same prefix and behind the same gate, so a
        // protected book's video would otherwise 401 and play nothing.
        ...(page.overlays
          ? {
              overlays: page.overlays.map((overlay) => {
                if (!("url" in overlay)) return overlay;
                const gated = gate(overlay.url);
                return gated ? { ...overlay, url: gated } : overlay;
              }),
            }
          : {}),
        images: gatedImages(page.images, slug, page.index, base),
      }),
    ),
  };
}

/**
 * The key this URL names inside the book's own storage, or null if it names
 * something else.
 *
 * One rule, matched on the prefix, rather than a pattern per kind of asset. The
 * patterns were what let things through: the overlay rule matched
 * `media/<hash>.<ext>` only, so an overlay whose image was one of the book's own
 * page renders — which the editor accepts, since any same-origin path is a valid
 * media URL — kept its canonical storage URL and went out around the password.
 * The theme's patterns had the mirror-image fault, matching `logo-<hash>.webp` at
 * the end of *any* URL, so a logo belonging to another book was rewritten into
 * this book's prefix and 404'd.
 *
 * Whether the key is one the proxy will actually serve is the proxy's decision,
 * not this function's. A URL under this prefix that the allowlist refuses becomes
 * a visible 400 rather than a quiet disclosure, which is the direction to be
 * wrong in.
 */
function ownKey(url: string, slug: string): string | null {
  // The query is carried over rather than dropped: it is where the `?v=` token
  // identifying the render lives, and the patterns this replaced were anchored at
  // the end of the string, so a stamped logo URL matched nothing and stayed put.
  const cut = url.search(/[?#]/);
  const path = cut < 0 ? url : url.slice(0, cut);
  const query = cut < 0 ? "" : url.slice(cut);

  const prefix = `books/${slug}/`;
  const at = path.indexOf(prefix);
  if (at < 0) return null;
  const key = path.slice(at + prefix.length);
  return key.length > 0 ? `${key}${query}` : null;
}
