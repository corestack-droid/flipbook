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
import { readLinkUrl, readMediaUrl } from "@/lib/overlays";
import { bounded, MAX_PAGE, oneOf } from "@/lib/fields";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EFFECTS = new Set<PageEffect>([
  "magazine", "book", "album", "notebook", "slideshow", "cards", "coverflow", "onepage",
]);

const BAR_SIZES = ["sm", "md", "lg"] as const;
const BAR_PLACES = ["bottom", "top", "left", "right"] as const;
const BAR_WEIGHTS = ["hairline", "regular", "bold"] as const;

const LOGO_PLACEMENTS = new Set([
  "brand",
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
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

  /*
   * Turning the download control off withdraws the file, rather than hiding a button.
   *
   * The manifest is public for an open book, so a `pdfUrl` left in it next to
   * `download: false` is the document still on offer to anyone who reads the JSON —
   * which is every viewer, since the manifest is how the viewer works. Turning it back
   * on republishes the same key, and `head` is what keeps that honest: a book rendered
   * without a stored source must not be given a link that 404s.
   */
  manifest.pdfUrl =
    next.controls?.download && (await storage.head(keys.source(slug)))
      ? storage.url(keys.source(slug))
      : null;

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
    // Where the logo sits, how wide it is out there, and where it points.
    logoPlacement: LOGO_PLACEMENTS.has(body.logoPlacement as string)
      ? (body.logoPlacement as Theme["logoPlacement"])
      : base.logoPlacement,
    logoWidth: bounded(body.logoWidth, { lo: 0.04, hi: 0.4 }, base.logoWidth),
    /*
     * The page the book opens on, 1-based and bounded to the book.
     *
     * Not bounded against `pageCount` here, because this route does not know it and a theme
     * outlives the document it was written for — replacing a 60-page PDF with a 12-page one
     * would otherwise leave a stored value pointing past the end. The viewer clamps on load,
     * which is the only place that knows how long the book currently is.
     */
    loadPage: bounded(body.loadPage, { lo: 1, hi: MAX_PAGE, whole: true }, base.loadPage),
    /*
     * The published window. `null` clears it; a number sets it; anything else leaves it.
     *
     * Not validated against each other or against the page count here, for the reason
     * `loadPage` gives — this route does not know how long the book is, and a theme outlives
     * its document. The viewer clamps both and ignores an inverted pair outright, so the
     * worst a bad value can do is publish the whole document.
     */
    startPage: bounded(body.startPage, { lo: 1, hi: MAX_PAGE, whole: true }, base.startPage),
    endPage: bounded(body.endPage, { lo: 1, hi: MAX_PAGE, whole: true }, base.endPage),
    // The control bar's three axes. An unknown value keeps the stored one, like every other
    // enum here — a typo in a field should not silently move somebody's toolbar.
    controlsSize: oneOf(body.controlsSize, BAR_SIZES, base.controlsSize),
    controlsPlacement: oneOf(body.controlsPlacement, BAR_PLACES, base.controlsPlacement),
    controlsWeight: oneOf(body.controlsWeight, BAR_WEIGHTS, base.controlsWeight),
    disposition:
      body.disposition === "adaptive" || body.disposition === "double" || body.disposition === "single"
        ? body.disposition
        : base.disposition,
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
          ? (readMediaUrl(body.audioUrl) ?? base.audioUrl)
          : base.audioUrl,
    /*
     * Where the logo points. Same three-way rule as `audioUrl` above — null removes it,
     * absent leaves it, a bad string keeps what was there rather than deleting it.
     *
     * `readMediaUrl` is the wrong check here: this is a link for a reader to follow, not a
     * file for the page to load, so `mailto:` and `tel:` are legitimate and an uploaded-media
     * path is not. `readLinkUrl` is the link allow-list the overlay editor already uses.
     */
    logoLink:
      body.logoLink === null
        ? null
        : typeof body.logoLink === "string"
          ? (readLinkUrl(body.logoLink) ?? base.logoLink)
          : base.logoLink,
    controls: mergeControls(base.controls, body.controls),
    ...backgroundFrom(base, body),
    ...paperFrom(body),
  };
}

/**
 * The paper switches: page depth, its edges, its shadow, its corners, and whether a lone
 * leaf is centred.
 *
 * Named one by one rather than spread from the body, for the reason `mergeControls` gives:
 * this is a public endpoint and the manifest is the viewer's only input, so a field reaches
 * a reader only if it is written down here. A non-boolean is dropped rather than coerced —
 * `"false"` off a form is a string, and `Boolean("false")` is true.
 *
 * Absent leaves the current value alone, which is what makes the editor's per-field PATCH
 * work without every request having to carry all five.
 */
function paperFrom(body: Record<string, unknown>): Partial<Theme> {
  const out: Partial<Theme> = {};
  if (typeof body.pageDepth === "boolean") out.pageDepth = body.pageDepth;
  if (typeof body.pageEdges === "boolean") out.pageEdges = body.pageEdges;
  if (typeof body.pageShadow === "boolean") out.pageShadow = body.pageShadow;
  if (typeof body.roundedCorners === "boolean") out.roundedCorners = body.roundedCorners;
  if (typeof body.centreSingle === "boolean") out.centreSingle = body.centreSingle;
  if (typeof body.hardCovers === "boolean") out.hardCovers = body.hardCovers;
  if (typeof body.centreGutter === "boolean") out.centreGutter = body.centreGutter;
  if (typeof body.pageBinding === "boolean") out.pageBinding = body.pageBinding;
  return out;
}

/**
 * The background: one setting with three sources, kept mutually exclusive here.
 *
 * A colour arriving clears the picture and the treatment, and so on for each. Left to merge
 * field by field, a theme could carry a picture *and* a colour and the reader's experience
 * would depend on which the viewer happened to check first — the sort of state that produces
 * "I removed the image and it is still there".
 *
 * Style only ever applies to a picture, so it is accepted alongside one and otherwise left
 * as it was rather than reset: someone adjusting transparency, changing their mind about the
 * picture, then choosing another should not find the slider back at the top.
 */
function backgroundFrom(base: Theme, body: Record<string, unknown>): Partial<Theme> {
  const colour = typeof body.backgroundColor === "string" ? body.backgroundColor : undefined;
  const out: Partial<Theme> = {};

  if (body.backgroundColor === null) {
    out.backgroundColor = null;
  } else if (isHex(colour)) {
    out.backgroundColor = colour;
    out.backgroundUrl = null;
    out.backgroundPreset = null;
  }

  const size = body.backgroundSize;
  if (size === "cover" || size === "contain" || size === "tile" || size === "stretch") {
    out.backgroundSize = size;
  }
  if (typeof body.backgroundPosition === "string" && POSITIONS.has(body.backgroundPosition)) {
    out.backgroundPosition = body.backgroundPosition;
  }
  const opacity = Number(body.backgroundOpacity);
  if (Number.isFinite(opacity)) out.backgroundOpacity = Math.min(Math.max(opacity, 0), 1);
  const blur = Number(body.backgroundBlur);
  if (Number.isFinite(blur)) out.backgroundBlur = Math.min(Math.max(Math.round(blur), 0), 40);

  return out;
}

/**
 * The nine keyword positions, as an allow-list.
 *
 * `background-position` accepts arbitrary lengths and percentages, and this value is written
 * into a stylesheet property from a public endpoint. A closed set is the whole defence.
 */
const POSITIONS = new Set([
  "top left", "top center", "top right",
  "center left", "center", "center right",
  "bottom left", "bottom center", "bottom right",
]);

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
