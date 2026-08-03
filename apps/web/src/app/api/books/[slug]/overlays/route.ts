import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { books, getDb } from "@flipbook/db";
import { createStorage } from "@flipbook/core/config";
import {
  keys,
  type Manifest,
  type NormRect,
  type Overlay,
  type OverlayMap,
} from "@flipbook/core";
import { getBook } from "@/lib/books";
import { canEdit } from "@/lib/access";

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

/** Enough for a page of hotspots; far short of a denial-of-service. */
const MAX_PER_PAGE = 24;
const MAX_URL = 2048;
const MAX_LABEL = 200;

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

/**
 * Rebuild one overlay from untrusted input, or reject it.
 *
 * Nothing is passed through. This is a public endpoint on an unclaimed book and
 * its output is rendered into the viewer — which is embedded in other people's
 * sites — so every field is re-derived and every URL is checked against a scheme
 * allow-list. `javascript:` in an `href` is a script that runs on their page.
 */
function readOverlay(raw: unknown, pageCount: number): Overlay | null {
  if (typeof raw !== "object" || raw === null) return null;
  const input = raw as Record<string, unknown>;

  const rect = readRect(input.rect);
  if (!rect) return null;

  const id = typeof input.id === "string" && input.id.length <= 64 ? input.id : randomUUID();
  const label =
    typeof input.label === "string" && input.label.trim().length > 0
      ? input.label.trim().slice(0, MAX_LABEL)
      : undefined;
  const base = { id, rect, ...(label ? { label } : {}) };

  switch (input.kind) {
    case "link": {
      const target = input.target as Record<string, unknown> | undefined;
      if (target?.type === "page") {
        const page = Number(target.page);
        if (!Number.isInteger(page) || page < 0 || page >= pageCount) return null;
        return { ...base, kind: "link", target: { type: "page", page } };
      }
      const url = readUrl(target?.url, ["http:", "https:", "mailto:", "tel:"]);
      return url ? { ...base, kind: "link", target: { type: "url", url } } : null;
    }
    case "image": {
      const url = readUrl(input.url, ["http:", "https:"]);
      return url ? { ...base, kind: "image", url } : null;
    }
    case "video": {
      const url = readUrl(input.url, ["http:", "https:"]);
      if (!url) return null;
      const poster = readUrl(input.poster, ["http:", "https:"]);
      return {
        ...base,
        kind: "video",
        url,
        ...(poster ? { poster } : {}),
        // Defaulting both to true is deliberate: an unmuted video that starts on
        // its own is the single most disliked thing a document can do.
        loop: input.loop !== false,
        muted: input.muted !== false,
      };
    }
    case "embed": {
      const url = readUrl(input.url, ["https:"]);
      return url ? { ...base, kind: "embed", url } : null;
    }
    case "audio": {
      const url = readUrl(input.url, ["http:", "https:"]);
      return url ? { ...base, kind: "audio", url, loop: input.loop !== false } : null;
    }
    default:
      return null;
  }
}

/** Inside the page, and big enough to hit. */
function readRect(raw: unknown): NormRect | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const [x, y, w, h] = raw.map(Number);
  if (![x, y, w, h].every((n) => Number.isFinite(n))) return null;
  // A 24×24 target on a 1000px page is about 2.4%; below that it is unhittable
  // and almost certainly a dragging accident rather than an intention.
  if (w < 0.01 || h < 0.01) return null;
  if (x < 0 || y < 0 || x + w > 1.0001 || y + h > 1.0001) return null;
  return [round(x), round(y), round(w), round(h)];
}

/** Four decimals is a tenth of a pixel on a 1000px page. */
const round = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * A URL, if it is one and its scheme is allowed.
 *
 * `javascript:`, `data:` and `blob:` are all rejected by omission — the first is
 * script injection on whatever page the viewer is embedded in, and the other two
 * are ways to smuggle one in.
 */
function readUrl(raw: unknown, schemes: string[]): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > MAX_URL) return null;

  // Relative URLs are ours — a media file we stored — and are resolved against
  // the viewer's own origin, so they cannot carry a scheme at all.
  if (value.startsWith("/") && !value.startsWith("//")) return value;

  try {
    const url = new URL(value);
    return schemes.includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}
