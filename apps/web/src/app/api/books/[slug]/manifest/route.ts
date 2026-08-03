import { NextResponse } from "next/server";
import { keys, type Manifest, type Page } from "@flipbook/core";
import { getBook, loadManifest } from "@/lib/books";
import { isProtected, isUnlocked } from "@/lib/protect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The manifest, behind the book's password.
 *
 * Only protected books are served from here. An open book keeps pointing the
 * viewer straight at storage, which is the fast path and the one that makes R2's
 * zero egress worth having — routing every open book through the app would pay a
 * proxy hop for a protection nobody asked for.
 *
 * Image URLs are rewritten on the way out. The stored manifest holds canonical
 * storage URLs, which for a public bucket are readable by anyone who has them; a
 * password that guards the page and not the pages is not a password. So a
 * protected book's viewer is handed proxy URLs, and the proxy checks the same
 * cookie this route did.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book || book.status !== "ready") {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }
  if (!isProtected(book)) {
    // Not an error the reader can act on, and not something to serve either:
    // an open book has a canonical URL and this is not it.
    return NextResponse.json({ error: "This book is not protected." }, { status: 404 });
  }
  if (!(await isUnlocked(book))) {
    return NextResponse.json({ error: "Locked." }, { status: 401 });
  }

  const manifest = await loadManifest(slug);
  if (!manifest) return NextResponse.json({ error: "Not found." }, { status: 404 });

  return NextResponse.json(proxied(manifest, slug), {
    headers: {
      // Private, and never shared: this body is only correct for a browser
      // holding the unlock cookie, so a shared cache must not keep it.
      "Cache-Control": "private, no-store",
    },
  });
}

/** Point every asset URL at the gated proxy for this book. */
function proxied(manifest: Manifest, slug: string): Manifest {
  const base = `/api/books/${slug}/asset`;
  /*
   * Rewritten from the URL the manifest already holds rather than rebuilt from a key,
   * so whatever it carries — including the `?v=` token identifying the render — survives
   * the trip through the gate. Rebuilding dropped the token and handed protected readers
   * a URL their cache had already answered a year ago.
   */
  const page = (url: string, index: number, variant: "thumb" | "screen" | "zoom") => {
    const tail = /pages\/[^/?#]+(\?[^#]*)?$/.exec(url)?.[0];
    return `${base}/${tail ?? keys.page(slug, index, variant).replace(`books/${slug}/`, "")}`;
  };

  // The logo lives under the same prefix and is served by the same gate, so it
  // needs the same rewrite — otherwise a protected book shows a broken image
  // where its logo should be.
  const logoUrl = manifest.theme?.logoUrl;
  const logoKey = logoUrl ? /(logo-[0-9a-f]{6,64}\.webp)$/.exec(logoUrl)?.[1] : undefined;
  const backgroundUrl = manifest.theme?.backgroundUrl;
  const backgroundKey = backgroundUrl
    ? /(background-[0-9a-f]{6,64}\.webp)$/.exec(backgroundUrl)?.[1]
    : undefined;
  const audioUrl = manifest.theme?.audioUrl;
  const audioKey = audioUrl
    ? /(media\/[0-9a-f]{8,64}\.[a-z0-9]+)$/.exec(audioUrl)?.[1]
    : undefined;

  return {
    ...manifest,
    theme: manifest.theme
      ? {
          ...manifest.theme,
          ...(logoKey ? { logoUrl: `${base}/${logoKey}` } : {}),
          ...(backgroundKey ? { backgroundUrl: `${base}/${backgroundKey}` } : {}),
          ...(audioKey ? { audioUrl: `${base}/${audioKey}` } : {}),
        }
      : manifest.theme,
    // The source PDF is the whole document in one file. A protected book must not
    // hand it over on a URL that skips the gate, and `download`/`print` controls
    // are the owner's to switch off separately.
    pdfUrl: manifest.pdfUrl ? `${base}/source.pdf` : manifest.pdfUrl,
    pages: manifest.pages.map(
      (p: Page): Page => ({
        ...p,
        // Overlay media sits under the same prefix and behind the same gate, so a
        // protected book's video would otherwise 401 and play nothing.
        ...(p.overlays
          ? {
              overlays: p.overlays.map((o) => {
                const media = /(media\/[0-9a-f]{8,64}\.[a-z0-9]+)$/.exec(
                  "url" in o ? o.url : "",
                )?.[1];
                return media ? { ...o, url: `${base}/${media}` } : o;
              }),
            }
          : {}),
        images: {
          ...p.images,
          thumb: p.images.thumb ? page(p.images.thumb, p.index, "thumb") : p.images.thumb,
          screen: p.images.screen ? page(p.images.screen, p.index, "screen") : p.images.screen,
          zoom: p.images.zoom ? page(p.images.zoom, p.index, "zoom") : p.images.zoom,
        },
      }),
    ),
  };
}
