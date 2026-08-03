import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { books, getDb } from "@flipbook/db";
import { createStorage } from "@flipbook/core/config";
import { keys, type Manifest, type Overlay, type OverlayMap } from "@flipbook/core";
import { getBook } from "@/lib/books";
import { canEdit } from "@/lib/access";
import { MAX_PER_PAGE, readOverlay } from "@/lib/overlays";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Authored overlays for one page.
 *
 * Written to both places, for the same reason the theme endpoint is: the manifest
 * is the viewer's only input, so the row alone changes nothing anyone can see —
 * and the row is what makes them survive a re-render.
 *
 * Everything is rebuilt from the request rather than merged into what was there.
 * A partial merge would need a way to say "delete this one", and "here is the
 * complete set for this page" needs no such vocabulary.
 */

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (book.status !== "ready") {
    return NextResponse.json({ error: "Still rendering." }, { status: 409 });
  }
  if (!(await canEdit(book))) {
    return NextResponse.json({ error: "This book belongs to someone else." }, { status: 403 });
  }

  let body: { page?: unknown; overlays?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Expected JSON." }, { status: 400 });
  }

  const pageCount = book.pageCount ?? 0;
  const page = Number(body.page);
  if (!Number.isInteger(page) || page < 0 || page >= pageCount) {
    return NextResponse.json({ error: "No such page." }, { status: 400 });
  }
  if (!Array.isArray(body.overlays)) {
    return NextResponse.json({ error: "`overlays` must be an array." }, { status: 400 });
  }
  if (body.overlays.length > MAX_PER_PAGE) {
    return NextResponse.json(
      { error: `That is more than ${MAX_PER_PAGE} overlays on one page.` },
      { status: 400 },
    );
  }

  const cleaned: Overlay[] = [];
  for (const raw of body.overlays) {
    const overlay = readOverlay(raw, pageCount);
    if (!overlay) {
      return NextResponse.json({ error: "One of those overlays is not valid." }, { status: 400 });
    }
    cleaned.push(overlay);
  }

  // Empty means "none on this page", which is stored as an absent key rather than
  // an empty array — otherwise a book accumulates a key per page ever edited.
  const next: OverlayMap = { ...(book.overlays ?? {}) };
  if (cleaned.length > 0) next[String(page)] = cleaned;
  else delete next[String(page)];

  const storage = await createStorage();
  const rawManifest = await storage.get(keys.manifest(slug));
  if (!rawManifest) {
    return NextResponse.json({ error: "Manifest missing." }, { status: 500 });
  }

  const manifest = JSON.parse(new TextDecoder().decode(rawManifest)) as Manifest;
  const target = manifest.pages[page];
  if (!target) return NextResponse.json({ error: "No such page." }, { status: 400 });
  if (cleaned.length > 0) target.overlays = cleaned;
  else delete target.overlays;

  await storage.put({
    key: keys.manifest(slug),
    body: new TextEncoder().encode(JSON.stringify(manifest)),
    contentType: "application/json",
    cacheControl: "public, max-age=60",
  });

  const db = await getDb();
  await db
    .update(books)
    .set({ overlays: next, updatedAt: new Date() })
    .where(eq(books.id, book.id));

  return NextResponse.json({ page, overlays: cleaned });
}
