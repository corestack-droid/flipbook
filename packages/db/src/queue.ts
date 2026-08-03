import { and, eq, lt, or, sql } from "drizzle-orm";
import type { Database } from "./index.js";
import { books, renderJobs, type RenderJob } from "./schema.js";

/**
 * A job locked this long is assumed orphaned by a dead worker.
 *
 * Expiry is computed from the database clock rather than the worker's, so
 * workers with skewed clocks cannot steal each other's live jobs — and it
 * sidesteps the drivers disagreeing about how to serialise a Date parameter.
 */
const LOCK_TIMEOUT_MINUTES = 15;
const MAX_ATTEMPTS = 3;

/**
 * Claim one job atomically.
 *
 * `FOR UPDATE SKIP LOCKED` lets any number of workers poll the same table
 * without coordinating: each transaction takes a row no one else holds, and
 * contention costs nothing. This is why the stack needs no broker.
 */
/**
 * Raw `RETURNING *` shape.
 *
 * Drizzle only camel-cases columns for queries it builds itself; raw SQL comes
 * back in the database's own snake_case. Typing `execute<RenderJob>()` compiles
 * happily and then hands you an object whose `bookId` is undefined, so the
 * mapping is written out rather than asserted.
 */
interface RawJobRow extends Record<string, unknown> {
  id: string;
  book_id: string;
  status: RenderJob["status"];
  attempts: number;
  progress: number;
  total: number | null;
  error: string | null;
  locked_at: Date | null;
  run_after: Date;
  created_at: Date;
}

function toJob(row: RawJobRow): RenderJob {
  return {
    id: row.id,
    bookId: row.book_id,
    status: row.status,
    attempts: row.attempts,
    progress: row.progress,
    total: row.total,
    error: row.error,
    lockedAt: row.locked_at,
    runAfter: row.run_after,
    createdAt: row.created_at,
  };
}

export async function claimJob(db: Database): Promise<RenderJob | null> {
  const claimed = await db.execute<RawJobRow>(sql`
    UPDATE render_jobs SET
      status = 'processing',
      locked_at = now(),
      attempts = attempts + 1
    WHERE id = (
      SELECT id FROM render_jobs
      WHERE run_after <= now()
        AND (
          status = 'pending'
          OR (
            status = 'processing'
            AND locked_at < now() - make_interval(mins => ${LOCK_TIMEOUT_MINUTES})
          )
        )
      ORDER BY created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING *
  `);

  // postgres-js returns an array; PGlite returns `{ rows }`.
  const rows = Array.isArray(claimed)
    ? claimed
    : (claimed as unknown as { rows: RawJobRow[] }).rows;

  return rows[0] ? toJob(rows[0]) : null;
}

export async function reportProgress(
  db: Database,
  jobId: string,
  progress: number,
  total: number,
): Promise<void> {
  await db
    .update(renderJobs)
    .set({ progress, total, lockedAt: new Date() })
    .where(eq(renderJobs.id, jobId));
}

export async function completeJob(
  db: Database,
  job: RenderJob,
  pageCount: number,
  title: string | null,
): Promise<void> {
  await db
    .update(renderJobs)
    .set({ status: "ready", progress: pageCount, total: pageCount })
    .where(eq(renderJobs.id, job.id));

  await db
    .update(books)
    .set({ status: "ready", pageCount, title, updatedAt: new Date() })
    .where(eq(books.id, job.bookId));
}

/**
 * Record a failure, scheduling a retry unless we're out of attempts.
 *
 * Backoff is exponential so a transient storage blip recovers on its own while
 * a genuinely broken PDF stops burning worker time after three tries.
 */
export async function failJob(
  db: Database,
  job: RenderJob,
  error: string,
): Promise<void> {
  const exhausted = job.attempts >= MAX_ATTEMPTS;
  const backoffSeconds = 30 * 2 ** job.attempts;

  await db
    .update(renderJobs)
    .set({
      status: exhausted ? "failed" : "pending",
      error,
      lockedAt: null,
      runAfter: new Date(Date.now() + (exhausted ? 0 : backoffSeconds * 1000)),
    })
    .where(eq(renderJobs.id, job.id));

  if (exhausted) {
    await db
      .update(books)
      .set({ status: "failed", error, updatedAt: new Date() })
      .where(eq(books.id, job.bookId));
  }
}

/** Anonymous books are swept after their TTL; claimed books have none. */
export async function expiredBookIds(db: Database): Promise<string[]> {
  const rows = await db
    .select({ id: books.id, slug: books.slug })
    .from(books)
    .where(
      and(
        lt(books.expiresAt, new Date()),
        or(eq(books.status, "ready"), eq(books.status, "failed")),
      ),
    )
    .limit(100);
  return rows.map((r) => r.slug);
}
