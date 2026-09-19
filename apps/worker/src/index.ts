/**
 * Render worker.
 *
 * Rasterising a large PDF takes minutes and hundreds of megabytes, which is
 * exactly why it never runs inside a web request (SPEC.md §3). This process
 * polls the queue, renders, and writes assets through the storage adapter.
 *
 * Scale it by running more copies — SKIP LOCKED makes that safe with no
 * coordination.
 */

import { createStorage } from "@flipbook/core/config";
import { keys } from "@flipbook/core";
import { MuPdfRenderer } from "@flipbook/ingest";
import { ensureSchema, getDb, books } from "@flipbook/db";
import {
  claimJob,
  completeJob,
  failJob,
  reportProgress,
} from "@flipbook/db/queue";
import { eq } from "drizzle-orm";
import { sweepExpired } from "./sweep.js";

const IDLE_POLL_MS = Number(process.env.WORKER_POLL_MS ?? 1000);
/**
 * How often to delete expired books.
 *
 * Here rather than in a separate cron because the worker is already the process
 * that owns the storage adapter and runs outside the request path — a second
 * scheduler would be a second thing to deploy for one query.
 */
const SWEEP_EVERY_MS = Number(process.env.WORKER_SWEEP_MS ?? 15 * 60 * 1000);

/**
 * How long one render may run before it is abandoned.
 *
 * **Under the queue's 15-minute lock timeout, and that is the whole point.** Without a
 * deadline a job that never finishes keeps its lock only until the timeout, after which
 * another worker claims the same book and renders it *again*, concurrently — so a document
 * pathological enough to hang does not occupy one worker, it recruits every worker in turn
 * and each one holds the memory. A deadline inside the lock window means the job fails,
 * once, with something the owner can read.
 *
 * `MAX_PAGES` in ingest refuses the documents whose cost is *visible* up front. This
 * catches the rest: a page that is one enormous vector path, a font that takes minutes to
 * shape, a file crafted to be slow rather than large. Between them, bytes are no longer the
 * only thing standing between an upload and the queue.
 *
 * Twelve minutes is chosen against the lock, not against a document: it has to leave room
 * for the failure to be written before another worker could claim the row. Raise the lock
 * first if you raise this.
 */
const RENDER_DEADLINE_MS = Number(
  process.env.WORKER_RENDER_DEADLINE_MS ?? 12 * 60 * 1000,
);

/**
 * Run a render, or give up on it.
 *
 * The timer does not *stop* the render — nothing can, short of killing the process, because
 * MuPDF and sharp are synchronous native work that does not observe an AbortSignal. What it
 * does is stop *waiting*, so the job is marked failed and the worker returns to the queue
 * rather than being held by one document for ever. The abandoned work finishes into nothing
 * and is collected; that is worth the memory it holds until it does.
 */
function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(
            `${what} exceeded ${Math.round(ms / 1000)}s and was abandoned`,
          ),
        ),
      ms,
    );
  });
  return Promise.race([work, deadline]).finally(() =>
    clearTimeout(timer),
  ) as Promise<T>;
}

const db = await getDb();
// Same rule as the web app: DDL on boot is a development convenience. In
// production the schema is applied once by `npm run db:migrate`, so a rolling
// deploy cannot alter a table under the version still serving.
if (process.env.NODE_ENV !== "production" || process.env.DB_BOOTSTRAP === "1") {
  await ensureSchema(db);
}
const storage = await createStorage();
const renderer = new MuPdfRenderer();

let running = true;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log("\nshutting down after current job…");
    running = false;
  });
}

console.log("worker ready — polling for jobs");

let nextSweep = 0;

async function maybeSweep(): Promise<void> {
  if (Date.now() < nextSweep) return;
  nextSweep = Date.now() + SWEEP_EVERY_MS;
  try {
    const result = await sweepExpired(db, storage);
    if (result.books || result.sessions || result.tokens || result.attempts) {
      console.log(
        `swept: ${result.books} book(s), ${result.sessions} session(s), ` +
          `${result.tokens} token(s), ${result.attempts} attempt(s)`,
      );
    }
  } catch (error) {
    console.error("sweep failed:", error);
  }
}

while (running) {
  const job = await claimJob(db).catch((error) => {
    console.error("claim failed:", error);
    return null;
  });

  if (!job) {
    // Idle is exactly when there is room for housekeeping.
    await maybeSweep();
    await sleep(IDLE_POLL_MS);
    continue;
  }

  const [book] = await db.select().from(books).where(eq(books.id, job.bookId));
  if (!book) {
    await failJob(db, job, "Book no longer exists");
    continue;
  }

  console.log(`→ ${book.slug} (attempt ${job.attempts})`);
  const started = Date.now();

  try {
    const source = await storage.get(keys.source(book.slug));
    if (!source) throw new Error("Source PDF missing from storage");

    await db
      .update(books)
      .set({ status: "processing", updatedAt: new Date() })
      .where(eq(books.id, book.id));

    let lastReport = 0;
    const manifest = await withDeadline(
      renderer.render(source, storage, {
        bookId: book.slug,
        title: book.title,
        subtitle: book.subtitle,
        theme: book.theme ?? undefined,
        // Same reason as the theme: authored on the book, not derived from the
        // document, so a re-render has to be handed them back.
        overlays: book.overlays ?? undefined,
        toc: book.toc ?? undefined,
        includeSource: true,
        onProgress(done, total) {
          // Throttle: the upload UI polls every second, so per-page writes would
          // be pure noise against the database.
          if (done === total || Date.now() - lastReport > 750) {
            lastReport = Date.now();
            void reportProgress(db, job.id, done, total).catch(() => {});
          }
        },
      }),
      RENDER_DEADLINE_MS,
      `Rendering ${book.slug}`,
    );

    await completeJob(db, job, manifest.pageCount, manifest.title);
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`✓ ${book.slug} — ${manifest.pageCount} pages in ${elapsed}s`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`✗ ${book.slug} — ${message}`);
    await failJob(db, job, message);
  }
}

process.exit(0);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
