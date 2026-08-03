import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { books, getDb } from "@flipbook/db";
import { createStorage } from "@flipbook/core/config";
import {
  DEFAULT_CONTROLS,
  DEFAULT_THEME,
  PALETTES,
  TYPE_PAIRS,
  keys,
  presetById,
  type Manifest,
  type PageEffect,
  type Theme,
} from "@flipbook/core";
import { getBook } from "@/lib/books";
import { canEdit } from "@/lib/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EFFECTS = new Set<PageEffect>([
  "magazine", "book", "album", "notebook", "slideshow", "cards", "coverflow", "onepage",
]);

/**
 * Re-theme a published book.
 *
 * The manifest is the viewer's only input, so a theme change has to be written
 * back into it — updating the database row alone would change nothing anyone
 * can see. Pages are untouched: re-theming never re-renders.
 */
export async function PATCH(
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

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const storage = await createStorage();
  const raw = await storage.get(keys.manifest(slug));
  if (!raw) {
    return NextResponse.json({ error: "Manifest missing." }, { status: 500 });
  }

  const manifest = JSON.parse(new TextDecoder().decode(raw)) as Manifest;
  const next = mergeTheme(manifest.theme ?? DEFAULT_THEME, body);
  manifest.theme = next;

  // Title and subtitle live on the manifest rather than the theme, but they are
  // edited from the same panel and have to be written to the same two places, so
  // they ride along here instead of needing a second endpoint.
  const title = text(body.title, 120);
  const subtitle = text(body.subtitle, 160);
  if (title !== undefined) manifest.title = title;
  if (subtitle !== undefined) manifest.subtitle = subtitle;

  await storage.put({
    key: keys.manifest(slug),
    body: new TextEncoder().encode(JSON.stringify(manifest)),
    contentType: "application/json",
    cacheControl: "public, max-age=60",
  });

  const db = await getDb();
  await db
    .update(books)
    .set({
      theme: next,
      ...(title !== undefined ? { title } : {}),
      ...(subtitle !== undefined ? { subtitle } : {}),
      updatedAt: new Date(),
    })
    .where(eq(books.id, book.id));

  return NextResponse.json({ theme: next, title: manifest.title, subtitle: manifest.subtitle });
}

/**
 * A same-origin path, or an https URL. Nothing else.
 *
 * Relative paths are ours — a file uploaded through `/media` — and cannot carry a
 * scheme at all. Everything else has to be `https:`, which rules out
 * `javascript:`, `data:` and `blob:` by omission rather than by blocklist.
 */
function mediaUrl(raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0 || value.length > 2048) return null;
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/**
 * A preset seeds the whole look; explicit fields then override it. That
 * ordering is what lets "Maison Noir, but with my brand's accent" work without
 * a separate concept.
 */
function mergeTheme(current: Theme, body: Record<string, unknown>): Theme {
  const preset = presetById(body.preset as string);
  const base: Theme = preset
    ? {
        ...current,
        palette: preset.palette,
        typePair: preset.typePair,
        accent: preset.accent,
        typeScale: preset.typeScale,
      }
    : current;

  const palette = body.palette as string | undefined;
  const typePair = body.typePair as string | undefined;
  const effect = body.effect as PageEffect | undefined;
  const accent = body.accent as string | undefined;
  const typeScale = Number(body.typeScale);

  return {
    ...base,
    palette: palette && palette in PALETTES ? (palette as Theme["palette"]) : base.palette,
    typePair:
      typePair && typePair in TYPE_PAIRS ? (typePair as Theme["typePair"]) : base.typePair,
    effect: effect && EFFECTS.has(effect) ? effect : base.effect,
    accent: isHex(accent) ? accent : base.accent,
    typeScale: Number.isFinite(typeScale)
      ? Math.min(Math.max(typeScale, 0.8), 1.3)
      : base.typeScale,
    rtl: typeof body.rtl === "boolean" ? body.rtl : base.rtl,
    // `null` removes it; absent leaves it alone; a string is accepted only if it
    // passes the scheme check, and *keeps the current value* if it does not.
    //
    // Falling through to null on a bad string would mean a mistyped URL silently
    // deleted a working soundtrack — which is what it did until this was tested.
    // Same rule as `accent` above: invalid input changes nothing.
    audioUrl:
      body.audioUrl === null
        ? null
        : typeof body.audioUrl === "string"
          ? (mediaUrl(body.audioUrl) ?? base.audioUrl)
          : base.audioUrl,
    controls: mergeControls(base.controls, body.controls),
  };
}

/**
 * Controls, merged key by key against the current contract.
 *
 * Starting from DEFAULT_CONTROLS rather than from whatever the manifest holds
 * means a book published before a flag existed picks up its default instead of
 * `undefined` — which is how `controls.print` would otherwise stay off forever
 * on every book already in the world. Unknown keys are dropped: this is a
 * public endpoint and the manifest is the viewer's only input.
 */
function mergeControls(
  current: Theme["controls"] | undefined,
  incoming: unknown,
): Theme["controls"] {
  const base = { ...DEFAULT_CONTROLS, ...current };
  if (!incoming || typeof incoming !== "object") return base;
  const patch = incoming as Record<string, unknown>;
  for (const key of Object.keys(DEFAULT_CONTROLS) as (keyof typeof DEFAULT_CONTROLS)[]) {
    if (typeof patch[key] === "boolean") base[key] = patch[key];
  }
  return base;
}

/**
 * A user-supplied string, or `undefined` to mean "not being changed".
 *
 * An empty string is a real value — it clears a subtitle — so it cannot be
 * conflated with absence, which is why this returns `undefined` rather than
 * null for a field the request did not mention.
 */
function text(value: unknown, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, max);
  return trimmed.length > 0 ? trimmed : null;
}

function isHex(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}
