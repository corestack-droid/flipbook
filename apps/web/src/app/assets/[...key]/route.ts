import { createStorage } from "@flipbook/core/config";
import { getBook } from "@/lib/books";
import { isProtected, isUnlocked } from "@/lib/protect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CONTENT_TYPES: Record<string, string> = {
  webp: "image/webp",
  json: "application/json",
  pdf: "application/pdf",
};

/**
 * Serve rendered assets from local storage.
 *
 * This is the canonical URL for an open book's pages, so it also has to honour a
 * book's password. Gating the page and the manifest is not enough: keys look like
 * `books/<slug>/pages/0000.screen.webp`, the slug is in the share link, and the
 * rest of the pattern is fixed — so a lock that skipped this route could be
 * walked straight around. Measured before the check existed: a locked book still
 * served page one from here with a 200.
 *
 * The check costs one indexed query per asset request. That is paid deliberately.
 * In production with a public bucket these URLs are served by R2 and this route is
 * never reached — which is the limitation, not a saving; see DEPLOY.md for what a
 * password can and cannot promise there.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ key: string[] }> },
): Promise<Response> {
  const { key } = await params;
  const path = key.join("/");

  // Path traversal would let a crafted URL read outside the storage root.
  if (key.some((segment) => segment === ".." || segment.includes("\0"))) {
    return new Response("Bad request", { status: 400 });
  }

  // `books/<slug>/…` is the only shape that belongs to a book, and so the only
  // one a password can apply to.
  const owner = /^books\/([^/]+)\//.exec(path)?.[1];
  if (owner) {
    const book = await getBook(owner);
    if (book && isProtected(book) && !(await isUnlocked(book))) {
      return new Response("Locked", { status: 401 });
    }
  }

  const storage = await createStorage();
  const bytes = await storage.get(path);
  if (!bytes) return new Response("Not found", { status: 404 });

  const extension = path.split(".").pop() ?? "";
  return new Response(bytes as BodyInit, {
    headers: {
      "Content-Type": CONTENT_TYPES[extension] ?? "application/octet-stream",
      "Cache-Control":
        extension === "json"
          ? "public, max-age=60"
          : "public, max-age=31536000, immutable",
      // The response now depends on a cookie for protected books, so a shared
      // cache must not hand one reader's hit to someone who never unlocked it.
      Vary: "Cookie",
    },
  });
}
