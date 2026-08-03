import { and, desc, eq, isNull } from "drizzle-orm";
import { getDb, templates } from "@flipbook/db";
import {
  DEFAULT_CONTROLS,
  DEFAULT_THEME,
  PALETTES,
  TYPE_PAIRS,
  type PageEffect,
  type Theme,
} from "@flipbook/core";

/**
 * Saved looks (SPEC.md §1.3).
 *
 * A template is a named `Theme` and nothing else — no pages, no book. That is
 * what makes it reusable across a whole catalogue and what makes this one table
 * rather than a feature.
 *
 * Scoped by `X-Flipbook-Workspace`, a random id the browser keeps. That is not
 * authentication and is not pretending to be: it matches the security posture
 * the rest of the app already has, where holding a slug is enough to re-theme a
 * book. When accounts land, `ownerId` takes over and these get claimed.
 */

export const runtime = "nodejs";

const MAX_NAME = 60;
const MAX_PER_WORKSPACE = 50;
const EFFECTS = new Set<PageEffect>([
  "magazine", "book", "album", "notebook", "slideshow", "cards", "coverflow", "onepage",
]);

function workspace(request: Request): string | null {
  const raw = request.headers.get("x-flipbook-workspace");
  return raw && /^[A-Za-z0-9_-]{8,64}$/.test(raw) ? raw : null;
}

/**
 * Keep only what a theme is allowed to contain.
 *
 * This is a public endpoint writing a blob that later gets merged into a
 * manifest — the viewer's only input. Anything not on the contract is dropped
 * rather than trusted.
 */
function sanitise(input: unknown): Theme {
  const raw = (input ?? {}) as Record<string, unknown>;
  const scale = Number(raw.typeScale);
  const controls = (raw.controls ?? {}) as Record<string, unknown>;
  const kept = { ...DEFAULT_CONTROLS };
  for (const key of Object.keys(DEFAULT_CONTROLS) as (keyof typeof DEFAULT_CONTROLS)[]) {
    if (typeof controls[key] === "boolean") kept[key] = controls[key];
  }

  return {
    ...DEFAULT_THEME,
    palette:
      typeof raw.palette === "string" && raw.palette in PALETTES
        ? (raw.palette as Theme["palette"])
        : DEFAULT_THEME.palette,
    typePair:
      typeof raw.typePair === "string" && raw.typePair in TYPE_PAIRS
        ? (raw.typePair as Theme["typePair"])
        : DEFAULT_THEME.typePair,
    effect: EFFECTS.has(raw.effect as PageEffect)
      ? (raw.effect as PageEffect)
      : DEFAULT_THEME.effect,
    accent:
      typeof raw.accent === "string" && /^#[0-9a-f]{6}$/i.test(raw.accent)
        ? raw.accent
        : DEFAULT_THEME.accent,
    typeScale: Number.isFinite(scale) ? Math.min(Math.max(scale, 0.8), 1.3) : 1,
    rtl: typeof raw.rtl === "boolean" ? raw.rtl : DEFAULT_THEME.rtl,
    controls: kept,
  };
}

export async function GET(request: Request) {
  const id = workspace(request);
  // See the note on `Vary` in `api/books` — this response is scoped the same way.
  const headers = { Vary: "X-Flipbook-Workspace" };
  if (!id) return Response.json({ templates: [] }, { headers });

  const db = await getDb();
  const rows = await db
    .select()
    .from(templates)
    .where(and(eq(templates.workspaceId, id), isNull(templates.ownerId)))
    .orderBy(desc(templates.createdAt))
    .limit(MAX_PER_WORKSPACE);

  return Response.json(
    {
      templates: rows.map((row) => ({
        id: row.id,
        name: row.name,
        theme: row.theme,
        createdAt: row.createdAt,
      })),
    },
    { headers },
  );
}

export async function POST(request: Request) {
  const id = workspace(request);
  if (!id) {
    return Response.json({ error: "Missing workspace." }, { status: 400 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const name = typeof body.name === "string" ? body.name.trim().slice(0, MAX_NAME) : "";
  if (!name) return Response.json({ error: "A template needs a name." }, { status: 400 });

  const db = await getDb();
  const existing = await db
    .select({ id: templates.id })
    .from(templates)
    .where(eq(templates.workspaceId, id));
  if (existing.length >= MAX_PER_WORKSPACE) {
    return Response.json(
      { error: `That is ${MAX_PER_WORKSPACE} templates — delete one first.` },
      { status: 409 },
    );
  }

  const [row] = await db
    .insert(templates)
    .values({ workspaceId: id, name, theme: sanitise(body.theme) })
    .returning();

  return Response.json(
    { template: { id: row.id, name: row.name, theme: row.theme, createdAt: row.createdAt } },
    { status: 201 },
  );
}

export async function DELETE(request: Request) {
  const id = workspace(request);
  const target = new URL(request.url).searchParams.get("id");
  if (!id || !target) {
    return Response.json({ error: "Missing workspace or id." }, { status: 400 });
  }

  const db = await getDb();
  // Scoped to the workspace, so an id alone is not enough to delete someone
  // else's template.
  await db
    .delete(templates)
    .where(and(eq(templates.id, target), eq(templates.workspaceId, id)));

  return new Response(null, { status: 204 });
}
