import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { getDb } from "@flipbook/db";
import { createStorage } from "@flipbook/core/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Is this instance actually able to serve?
 *
 * A liveness probe that only proves the process is listening is worth very little here: the
 * two things that break in production are the database being unreachable and storage being
 * misconfigured, and in both cases Next goes on answering requests perfectly happily while
 * every book 500s. So this checks the dependencies rather than itself.
 *
 * **Storage is checked by reading a key that does not exist.** A driver that is configured
 * and reachable answers `null`; one that is misconfigured throws. That distinction is the
 * whole check — there is nothing to write and nothing to clean up, and it costs one HEAD
 * against the bucket. It also catches the failure `DEPLOY.md` warns about, where the web app
 * and the worker disagree about where storage lives: `driver` is reported so the two can be
 * compared without shell access to either.
 *
 * Deliberately not authenticated. It exposes no data — a driver name and two booleans — and
 * a probe that needs a credential is a probe that will be configured wrong.
 */
export async function GET(): Promise<NextResponse> {
  const checks: Record<string, { ok: boolean; detail?: string }> = {};

  try {
    const db = await getDb();
    await db.execute(sql`select 1`);
    checks.database = { ok: true };
  } catch (error) {
    checks.database = { ok: false, detail: message(error) };
  }

  try {
    const storage = await createStorage();
    // A key that cannot exist: `null` proves reachable-and-configured, a throw proves not.
    await storage.get("__health__/probe");
    checks.storage = { ok: true, detail: driverName() };
  } catch (error) {
    checks.storage = { ok: false, detail: message(error) };
  }

  const ok = Object.values(checks).every((c) => c.ok);
  return NextResponse.json(
    { ok, checks, version: process.env.npm_package_version ?? null },
    {
      /*
       * 503 when a dependency is down, so a load balancer takes this instance out rather
       * than sending readers to an instance that will 500 every book. Nothing here is
       * cacheable — a cached health check is an outage nobody can see.
       */
      status: ok ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    },
  );
}

/** Which storage driver the five R2 variables selected, without leaking their values. */
function driverName(): string {
  const r2 =
    process.env.R2_ACCOUNT_ID &&
    process.env.R2_ACCESS_KEY_ID &&
    process.env.R2_SECRET_ACCESS_KEY &&
    process.env.R2_BUCKET &&
    process.env.R2_PUBLIC_URL;
  return r2 ? "r2" : "filesystem";
}

/**
 * The reason, without the stack.
 *
 * A probe response is a public surface, so it says *that* the database is unreachable and
 * not which host refused the connection.
 */
function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}
