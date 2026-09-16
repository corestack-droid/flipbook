import { createStorage } from "@flipbook/core/config";
import { getBook } from "@/lib/books";
import { isProtected, isUnlocked } from "@/lib/protect";
import { isGatedAssetKey } from "../../gate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTENT_TYPES: Record<string, string> = {
  webp: "image/webp",
  json: "application/json",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
};

/**
 * A protected book's assets, behind its password.
 *
 * The counterpart to the gated manifest: page images are the document, so they
 * have to pass the same check the manifest did. Every key is rebuilt from the
 * slug rather than taken from the URL, so this route cannot be talked into
 * reading another book's storage — or anything outside storage at all.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ slug: string; key: string[] }> },
): Promise<Response> {
  const { slug, key } = await params;
  const book = await getBook(slug);
  if (!book || book.status !== "ready") return new Response("Not found", { status: 404 });
  if (!isProtected(book)) return new Response("Not found", { status: 404 });
  if (!(await isUnlocked(book))) return new Response("Locked", { status: 401 });

  // The suffix is the only free part, and it is validated rather than trusted:
  // no separators, no traversal, no nulls. Prefixing with the slug afterwards
  // means a crafted path cannot escape this book's own prefix. The allowlist is
  // built from the same variant list the manifest rewrite uses, so this route
  // cannot refuse a URL that route just handed out.
  const suffix = key.join("/");
  if (!isGatedAssetKey(suffix)) {
    return new Response("Bad request", { status: 400 });
  }

  const storage = await createStorage();
  const bytes = await storage.get(`books/${slug}/${suffix}`);
  if (!bytes) return new Response("Not found", { status: 404 });

  const extension = suffix.split(".").pop() ?? "";
  return new Response(bytes as BodyInit, {
    headers: {
      "Content-Type": CONTENT_TYPES[extension] ?? "application/octet-stream",
      // Cacheable by the browser that unlocked it, never by a shared cache. The
      // bytes are immutable, so a private cache is safe and worth having: a
      // protected book is read page by page like any other.
      "Cache-Control": "private, max-age=31536000, immutable",
      // The gate is a cookie, so a cache keyed without it would serve these to
      // someone who never entered the password.
      Vary: "Cookie",
    },
  });
}
