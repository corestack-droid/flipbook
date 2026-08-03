import { sql } from "drizzle-orm";
import { getDb, rows } from "@flipbook/db";

/**
 * Upload throttling.
 *
 * Rendering is minutes of CPU and hundreds of megabytes per file, on an endpoint
 * that needs no account — which is the product's whole promise and also an
 * invitation. Without a ceiling the first person to notice can exhaust a free
 * tier's storage and keep the queue busy indefinitely.
 *
 * Counted in Postgres rather than in memory, because the web app is meant to run
 * as more than one instance and a per-process counter would multiply the limit by
 * however many are up.
 *
 * Deliberately generous. This is a brake on abuse, not a paywall — someone
 * converting a morning's worth of catalogues should never meet it.
 */

/** Per workspace, per window. */
const PER_WORKSPACE = 12;
/** Across everything, per window — the backstop when workspace ids are forged. */
const GLOBAL = 120;
const WINDOW_MINUTES = 60;

export interface Verdict {
  ok: boolean;
  retryAfterMinutes: number;
}

export async function checkUploadQuota(workspaceId: string | null): Promise<Verdict> {
  const db = await getDb();
  const since = new Date(Date.now() - WINDOW_MINUTES * 60_000).toISOString();

  const [counts] = rows<{ mine: string; total: string }>(
    await db.execute(sql`
      SELECT
        count(*) FILTER (WHERE workspace_id IS NOT DISTINCT FROM ${workspaceId}) AS mine,
        count(*)                                                                AS total
      FROM books
      WHERE created_at >= ${since}::timestamptz
    `),
  );

  const mine = Number(counts?.mine ?? 0);
  const total = Number(counts?.total ?? 0);
  const ok = mine < PER_WORKSPACE && total < GLOBAL;
  return { ok, retryAfterMinutes: ok ? 0 : WINDOW_MINUTES };
}
