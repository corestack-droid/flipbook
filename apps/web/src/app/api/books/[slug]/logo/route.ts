import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import sharp from "sharp";
// sharp 0.34 moved its types behind `export =`; see the note in packages/ingest/rasterize.ts.
import type { Sharp } from "sharp";
import { books, getDb } from "@flipbook/db";
import { createStorage } from "@flipbook/core/config";
import { DEFAULT_THEME, IMMUTABLE, keys, type Manifest, type Theme } from "@flipbook/core";
import { getBook } from "@/lib/books";
import { canEdit } from "@/lib/access";
import { inspectLogo, logoNote, logoProblem } from "@/lib/logo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * A book's own logo, shown in the viewer's header.
 *
 * `theme.logoUrl` has been in the manifest contract and rendered by the viewer
 * since the beginning with nothing able to set it — a half-built feature, which
 * is worse than an absent one because it reads as broken rather than as missing.
 *
 * Three decisions worth stating:
 *
 * **Re-encoded, never passed through.** Whatever comes in is decoded and written
 * out as WebP at a bounded size. That normalises a 4000px PNG somebody dragged
 * off their desktop, and it means the bytes served from our origin are bytes we
 * produced rather than a file we accepted.
 *
 * **No SVG.** An SVG can carry script, and this is served from the same origin as
 * the app — accepting one would be handing anybody who can edit a book a stored
 * XSS. Rasterising an SVG would be safe, but "your logo went fuzzy" is a worse
 * answer than "send a PNG".
 *
 * **Keyed by content hash.** Pages are served immutable for a year, so a fixed
 * key would keep serving the old logo after a replacement.
 */

/** Generous for a logo, mean enough that nobody uploads a photo library. */
const MAX_BYTES = 4 * 1024 * 1024;
/** The viewer draws it 28px tall, so this is comfortably retina and no more. */
const MAX_HEIGHT = 96;
/** A logo can be a wordmark; this stops it becoming a banner. */
const MAX_WIDTH = 520;

const ACCEPTED = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export async function POST(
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

  let file: File | null = null;
  try {
    const form = await request.formData();
    const value = form.get("file");
    if (value instanceof File) file = value;
  } catch {
    return NextResponse.json({ error: "Expected a file upload." }, { status: 400 });
  }
  if (!file) return NextResponse.json({ error: "No file uploaded." }, { status: 400 });

  if (file.size > MAX_BYTES) {
    return NextResponse.json(
      { error: "That image is over 4 MB. A logo does not need to be." },
      { status: 413 },
    );
  }
  if (file.type === "image/svg+xml") {
    return NextResponse.json(
      { error: "SVG is not accepted. Send a PNG with a transparent background." },
      { status: 415 },
    );
  }
  if (!ACCEPTED.has(file.type)) {
    return NextResponse.json({ error: "Send a PNG, JPEG, WebP or GIF." }, { status: 415 });
  }

  // Re-encoded rather than trusted. `sharp` also fails here on anything that is
  // not really an image, which is the actual content check — the declared MIME
  // type is just the client's opinion.
  const source = Buffer.from(await file.arrayBuffer());
  const encode = (input: Sharp) =>
    input
      .resize({
        width: MAX_WIDTH,
        height: MAX_HEIGHT,
        fit: "inside",
        // Never upscale: a small logo blown up is worse than a small logo.
        withoutEnlargement: true,
      })
      .webp({ quality: 92 })
      .toBuffer({ resolveWithObject: true });

  let body: Buffer;
  let width: number;
  let height: number;
  try {
    // Trimmed first, because a logo exported for a document usually sits in a wide
    // field of empty space — one of these was 1972x548 of which the artwork was
    // 436x152. Scaling that to fit means scaling the emptiness and leaving the logo
    // tiny, so the margin comes off before anything is measured.
    body = (await encode(sharp(source).trim())).data;
    const shrunk = await sharp(body).metadata();
    width = shrunk.width ?? 0;
    height = shrunk.height ?? 0;
  } catch {
    // Trimming is an improvement, not a requirement. An image it cannot handle is
    // still a perfectly good logo.
    try {
      const output = await encode(sharp(source));
      body = output.data;
      width = output.info.width;
      height = output.info.height;
    } catch {
      return NextResponse.json(
        { error: "That file could not be read as an image." },
        { status: 400 },
      );
    }
  }

  // Looked at, not just measured. A blank rectangle is a valid image and an invalid
  // logo, and it is worth catching here rather than in somebody's published book.
  let note: string | null = null;
  try {
    const { data, info } = await sharp(body)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const look = inspectLogo(data, info.width * info.height);
    const problem = logoProblem(look);
    if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    note = logoNote(look);
  } catch {
    // Unreadable at this point would be surprising — it was just encoded — and is
    // not a reason to refuse a logo that is otherwise fine.
  }

  const hash = createHash("sha256").update(body).digest("hex").slice(0, 12);
  const key = keys.logo(slug, hash);

  const storage = await createStorage();
  await storage.put({ key, body, contentType: "image/webp", cacheControl: IMMUTABLE });

  const logoUrl = storage.url(key);
  const previous = await writeTheme(slug, book.id, logoUrl);

  // Only after the new one is stored and referenced — the other order can leave a
  // book pointing at an object that has been deleted.
  //
  // And only if it is genuinely a different object. The key is a content hash, so
  // uploading the same image twice lands on the same key: without this check the
  // route wrote the file and then deleted it as "the previous one", leaving the
  // manifest pointing at a 404. Which is exactly what it did.
  if (previous !== logoUrl) await removeIfOurs(previous, slug);

  // The note rides along rather than being an error: the logo is stored and in use.
  return NextResponse.json({ logoUrl, width, height, ...(note ? { note } : {}) });
}

/** Take the logo off again. */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const book = await getBook(slug);
  if (!book) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!(await canEdit(book))) {
    return NextResponse.json({ error: "This book belongs to someone else." }, { status: 403 });
  }

  const previous = await writeTheme(slug, book.id, null);
  await removeIfOurs(previous, slug);
  return NextResponse.json({ logoUrl: null });
}

/**
 * Write `logoUrl` to both places the theme lives, and report what it replaced.
 *
 * The manifest is the viewer's only input, so the database row alone changes
 * nothing anyone can see — the same reason the theme endpoint writes twice.
 */
async function writeTheme(
  slug: string,
  bookId: string,
  logoUrl: string | null,
): Promise<string | null> {
  const storage = await createStorage();
  const raw = await storage.get(keys.manifest(slug));
  if (!raw) throw new Error("manifest missing");

  const manifest = JSON.parse(new TextDecoder().decode(raw)) as Manifest;
  const current: Theme = manifest.theme ?? DEFAULT_THEME;
  const previous = current.logoUrl ?? null;

  const next: Theme = { ...current, logoUrl };
  manifest.theme = next;

  await storage.put({
    key: keys.manifest(slug),
    body: new TextEncoder().encode(JSON.stringify(manifest)),
    contentType: "application/json",
    cacheControl: "public, max-age=60",
  });

  const db = await getDb();
  await db.update(books).set({ theme: next, updatedAt: new Date() }).where(eq(books.id, bookId));

  return previous;
}

/**
 * Delete a superseded logo, but only if it is one of ours.
 *
 * `logoUrl` is a URL, and a book published before this endpoint existed could in
 * principle hold one pointing anywhere. Deriving the key from the URL and checking
 * it against this book's own prefix means a crafted value cannot make this delete
 * something else.
 */
async function removeIfOurs(url: string | null, slug: string): Promise<void> {
  if (!url) return;
  const match = /(books\/[^/]+\/logo-[0-9a-f]{6,64}\.webp)$/.exec(url);
  const key = match?.[1];
  if (!key || !key.startsWith(`books/${slug}/`)) return;

  const storage = await createStorage();
  await storage.delete(key).catch(() => {});
}
