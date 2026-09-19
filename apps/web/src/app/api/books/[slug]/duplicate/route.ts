import { NextResponse } from "next/server";
import { books, getDb } from "@flipbook/db";
import { createStorage } from "@flipbook/core/config";
import { generateSlug } from "@flipbook/core/slug";
import { IMMUTABLE, PAGE_VARIANTS, keys, type Manifest, type Overlay } from "@flipbook/core";
import { getBook, loadManifest, ANONYMOUS_TTL_DAYS } from "@/lib/books";
import { canEdit } from "@/lib/access";
import { workspaceFrom } from "@/lib/workspace";
import { currentUser } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Copy a book.
 *
 * The rendered assets are copied rather than re-rendered, and that is the whole
 * design decision. Re-rendering would be a dozen lines and reuse the pipeline, but
 * it would also take minutes of CPU per copy and — worse — need the worker to be
 * running. Duplicating a book while the worker is off would hand you a draft stuck
 * at "pending" for something that was already finished. Copying makes it instant
 * and works with nothing else up.
 *
 * There is no `list` on the storage adapter, so nothing here enumerates. Every key
 * is derived from the manifest, which already names exactly what exists.
 *
 * What comes across: the pages, the source PDF, the text layer, the theme, the
 * logo, the overlays, and the password. What does not: who has read it. A copy has
 * no audience yet, and inheriting one would make its analytics a lie.
 *
 * The password *is* inherited, deliberately. Silently unlocking a copy of a
 * protected document is the kind of surprise that ends up on a news site.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  const { slug } = await params;
  const source = await getBook(slug);
  if (!source) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (!(await canEdit(source))) {
    return NextResponse.json({ error: "This book belongs to someone else." }, { status: 403 });
  }
  if (source.status !== "ready") {
    return NextResponse.json(
      { error: "Wait for this one to finish rendering first." },
      { status: 409 },
    );
  }

  const manifest = await loadManifest(slug);
  if (!manifest) return NextResponse.json({ error: "Manifest missing." }, { status: 500 });

  const storage = await createStorage();
  const target = generateSlug();

  /**
   * Copy one object if it exists. Absent is normal — `compact` and `zoom` are
   * both optional, and a book rendered before either existed has neither.
   */
  const copy = async (from: string, to: string, contentType: string): Promise<boolean> => {
    const bytes = await storage.get(from);
    if (!bytes) return false;
    await storage.put({ key: to, body: bytes, contentType, cacheControl: IMMUTABLE });
    return true;
  };

  // Pages, by index and variant, straight off the manifest. The variants come from
  // the shared list rather than being spelled out here, because spelling them out
  // missed `compact`: nothing copied those objects and nothing rewrote their URLs,
  // so a copy's manifest kept pointing at the original book's storage — a 1x reader
  // of the copy was reading the original, and got a 401 for it once the original was
  // protected.
  const rewritten: Manifest["pages"] = [];
  for (const page of manifest.pages) {
    const images = { ...page.images };
    for (const variant of PAGE_VARIANTS) {
      if (!page.images[variant]) continue;
      const from = keys.page(slug, page.index, variant);
      const to = keys.page(target, page.index, variant);
      if (await copy(from, to, "image/webp")) images[variant] = storage.url(to);
      else delete images[variant];
    }
    rewritten.push({ ...page, images, ...(page.overlays ? { overlays: page.overlays } : {}) });
  }

  await copy(keys.text(slug), keys.text(target), "application/json");
  const hasSource = await copy(keys.source(slug), keys.source(target), "application/pdf");

  // The logo is content-addressed, so its key is only knowable from the theme.
  const theme = { ...(source.theme ?? {}) };
  const logoKey = /(books\/[^/]+\/logo-[0-9a-f]{6,64}\.webp)$/.exec(theme.logoUrl ?? "")?.[1];
  if (logoKey?.startsWith(`books/${slug}/`)) {
    const to = logoKey.replace(`books/${slug}/`, `books/${target}/`);
    if (await copy(logoKey, to, "image/webp")) theme.logoUrl = storage.url(to);
  }

  // The soundtrack, same idea — its key is only knowable from the theme.
  const audioKey = /(books\/[^/]+\/media\/[0-9a-f]{8,64}\.[a-z0-9]+)$/.exec(
    theme.audioUrl ?? "",
  )?.[1];
  if (audioKey?.startsWith(`books/${slug}/`)) {
    const to = audioKey.replace(`books/${slug}/`, `books/${target}/`);
    if (await copy(audioKey, to, mimeFor(to.split(".").pop() ?? ""))) theme.audioUrl = storage.url(to);
  }

  // Overlay media, likewise — derived from the overlays rather than listed.
  const mediaMap = new Map<string, string>();
  for (const page of rewritten) {
    if (!page.overlays) continue;
    const moved: Overlay[] = [];
    for (const overlay of page.overlays) {
      // Narrowed here rather than read defensively further down: a link overlay has
      // no `url` at all, so spreading one with a `url` added is not just untidy —
      // it does not typecheck, which is the type doing its job.
      if (!("url" in overlay)) {
        moved.push(overlay);
        continue;
      }

      const key = /(books\/[^/]+\/media\/[0-9a-f]{8,64}\.[a-z0-9]+)$/.exec(overlay.url)?.[1];
      if (!key || !key.startsWith(`books/${slug}/`)) {
        // Somebody else's URL — a YouTube embed, an image hosted elsewhere. It
        // needs no copying and must not be rewritten.
        moved.push(overlay);
        continue;
      }

      let next = mediaMap.get(key);
      if (next === undefined) {
        const to = key.replace(`books/${slug}/`, `books/${target}/`);
        const copied = await copy(key, to, mimeFor(to.split(".").pop() ?? ""));
        if (copied) {
          next = storage.url(to);
          // Two overlays can share one file; copy it once.
          mediaMap.set(key, next);
        }
      }
      moved.push(next ? { ...overlay, url: next } : overlay);
    }
    page.overlays = moved;
  }

  const title = `${source.title ?? "Untitled"} copy`;
  const copiedTheme = { ...manifest.theme, ...theme };
  const copiedManifest: Manifest = {
    ...manifest,
    id: target,
    title,
    theme: copiedTheme,
    pages: rewritten,
    // The copy inherits the original's answer to "is this document on offer?",
    // not just its bytes: duplicating a book whose download is off must not be a
    // way to publish the source PDF. Read from the theme the copy is actually
    // given, so the link and the control cannot disagree.
    pdfUrl:
      hasSource && (copiedTheme.controls?.download ?? false)
        ? storage.url(keys.source(target))
        : null,
    textUrl: manifest.textUrl ? storage.url(keys.text(target)) : manifest.textUrl,
  };

  await storage.put({
    key: keys.manifest(target),
    body: new TextEncoder().encode(JSON.stringify(copiedManifest)),
    contentType: "application/json",
    cacheControl: "public, max-age=60",
  });

  // The copy belongs to whoever asked for it, not to whoever owns the original —
  // which for an unclaimed book is anybody holding the link.
  const user = await currentUser();
  const db = await getDb();
  const [created] = await db
    .insert(books)
    .values({
      slug: target,
      ownerId: user?.id ?? null,
      workspaceId: user ? null : workspaceFrom(request),
      title,
      subtitle: source.subtitle,
      filename: source.filename,
      pageCount: source.pageCount,
      theme,
      overlays: source.overlays,
      passwordHash: source.passwordHash,
      status: "ready",
      // Anonymous copies expire like anonymous uploads; a claimed one does not.
      expiresAt: user ? null : new Date(Date.now() + ANONYMOUS_TTL_DAYS * 86_400_000),
    })
    .returning();

  return NextResponse.json({ slug: created.slug, title }, { status: 201 });
}

function mimeFor(extension: string): string {
  const types: Record<string, string> = {
    webp: "image/webp",
    mp4: "video/mp4",
    webm: "video/webm",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    ogg: "audio/ogg",
    wav: "audio/wav",
  };
  return types[extension] ?? "application/octet-stream";
}
