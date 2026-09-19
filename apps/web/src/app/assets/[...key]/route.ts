import { createStorage } from "@flipbook/core/config";
import { getBook } from "@/lib/books";
import { isProtected, isUnlocked } from "@/lib/protect";
import { contentTypeFor } from "@/lib/media-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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
 * With a public bucket (`R2_PUBLIC_URL`, no `R2_PRIVATE`) these URLs are served by
 * R2 and this route is never reached — which is the limitation, not a saving. With
 * `R2_PRIVATE` set it is reached for every asset of every book, which is the point:
 * it is the only place a cookie can be checked. See DEPLOY.md.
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
  let protectedBook = false;
  if (owner) {
    const book = await getBook(owner);
    if (book && isProtected(book)) {
      protectedBook = true;
      if (!(await isUnlocked(book))) return new Response("Locked", { status: 401 });
    }
  }

  const storage = await createStorage();
  const bytes = await storage.get(path);
  if (!bytes) return new Response("Not found", { status: 404 });

  const extension = path.split(".").pop() ?? "";
  return new Response(bytes as BodyInit, {
    headers: {
      "Content-Type": contentTypeFor(path),
      /*
       * A protected book's bytes are never `public`, whatever `Vary` says.
       *
       * `Vary: Cookie` is the correct instruction and not a sufficient one: a CDN
       * is free to ignore it, and several normalise or drop cookies before they
       * ever reach the cache key. The failure mode is one reader's unlocked page
       * being handed to somebody who never entered the password — so the
       * cacheability is decided by whether the book is protected, and `Vary`
       * stays for the open case where an intermediary may legitimately store it.
       */
      "Cache-Control": `${protectedBook ? "private" : "public"}, ${
        // The manifest carries theme settings and stays revalidatable; the bytes
        // of a render never change under their stamped URL.
        extension === "json" ? "max-age=60" : "max-age=31536000, immutable"
      }`,
      Vary: "Cookie",
    },
  });
}
