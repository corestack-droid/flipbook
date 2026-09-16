import { NextResponse } from "next/server";
import { getBook, loadManifest } from "@/lib/books";
import { isProtected, isUnlocked } from "@/lib/protect";
import { gatedManifest } from "../gate";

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
 * Asset URLs are rewritten on the way out, by `gatedManifest` — which lives with
 * the proxy's allowlist rather than here, because the two have to agree about
 * every variant and once did not.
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

  return NextResponse.json(gatedManifest(manifest, slug), {
    headers: {
      // Private, and never shared: this body is only correct for a browser
      // holding the unlock cookie, so a shared cache must not keep it.
      "Cache-Control": "private, no-store",
    },
  });
}
