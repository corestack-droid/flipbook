/**
 * Is this environment fit to serve?
 *
 * Every check here is something that has gone wrong in a deploy rather than in a
 * test, and they share a shape: the app starts perfectly, answers requests
 * cheerfully, and is wrong in a way nobody sees until a reader does. A storage
 * driver that fell back to disk because one variable of five was mistyped; share
 * links that say `localhost` because `SITE_URL` was never set; a render deadline
 * longer than the queue's lock, so a hung job is rendered twice at once.
 *
 * Two severities, and the difference matters:
 *
 *   **error**    this will serve something wrong. Exits non-zero.
 *   **warning**  this is a choice, and it may be the wrong one. Exits zero.
 *
 * Run it before the first deploy and in the release pipeline:
 *
 *   npm run preflight
 *
 * It reads the environment and nothing else — no database, no bucket, no network.
 * `/api/health` is the counterpart that proves the things this one only checks the
 * spelling of.
 */
import { storageDriver } from "@flipbook/core/config";

const problems = [];
const note = (level, message, detail) => problems.push({ level, message, detail });

const env = (name) => process.env[name]?.trim() || undefined;
const production = env("NODE_ENV") === "production";

/* ── The database ─────────────────────────────────────────────────────────── */

const database = env("DATABASE_URL") ?? env("FLIPBOOK_DATABASE_URL");
if (!database) {
  // Only a failure where something is actually being served: the dev entry points
  // pin a localhost default on purpose, so a bare shell missing it is normal.
  note(
    production ? "error" : "warning",
    "DATABASE_URL is not set.",
    "The web app and the worker share a Postgres queue; PGlite is single-writer and cannot carry it. Locally, `npm run dev` supplies postgresql://localhost:5432/flipbook.",
  );
} else if (production && /@(localhost|127\.0\.0\.1)\b/.test(database)) {
  note("error", "DATABASE_URL points at localhost in production.", "This is the deploy that migrated and served against the wrong database.");
} else if (production && !/sslmode=/.test(database)) {
  note("warning", "DATABASE_URL does not name an sslmode.", "Managed Postgres usually wants ?sslmode=require.");
}

/* ── Storage ──────────────────────────────────────────────────────────────── */

let driver;
try {
  driver = storageDriver();
} catch (error) {
  note("error", "Storage is misconfigured.", error.message);
}

if (driver === "filesystem" && production) {
  note(
    "warning",
    "Storage is the local filesystem.",
    "The worker writes rendered pages and the web app reads them, so in production they must be the same disk — a shared volume, or one machine. Two containers with their own disks means every book 404s its own pages.",
  );
}
if (driver === "r2") {
  note(
    "warning",
    "The bucket serves assets directly (R2_PUBLIC_URL, no R2_PRIVATE).",
    "Fast and free of egress, and it is the configuration in which a book password protects the page but not the pages: R2 cannot check a cookie. Set R2_PRIVATE=1 if passwords need to hold.",
  );
}

/* ── The origin ───────────────────────────────────────────────────────────── */

const site = env("SITE_URL") ?? (env("VERCEL_URL") ? `https://${env("VERCEL_URL")}` : undefined);
if (!site) {
  note(
    production ? "error" : "warning",
    "SITE_URL is not set.",
    "Share links, QR codes, OG cards and embed codes are absolute URLs built from it. Unset, they are all http://localhost:3000 — which is what shipped once.",
  );
} else {
  try {
    const url = new URL(site);
    if (production && url.protocol !== "https:") {
      note("error", `SITE_URL is not https (${site}).`, "Cookies are marked secure in production, so sign-in over http silently fails.");
    }
  } catch {
    note("error", `SITE_URL is not a URL (${site}).`, "It wants an absolute origin, e.g. https://quire.example.com");
  }
}

/* ── Mail ─────────────────────────────────────────────────────────────────── */

if (!env("RESEND_API_KEY")) {
  note("warning", "RESEND_API_KEY is not set.", "Sign-in links are written to the log instead of sent, so nobody but you can claim a book.");
} else if (!env("MAIL_FROM")) {
  note("error", "RESEND_API_KEY is set but MAIL_FROM is not.", "Resend refuses a send with no from address, so every sign-in fails.");
}

/* ── The worker's two timers ──────────────────────────────────────────────── */

const QUEUE_LOCK_MS = 15 * 60_000;
const deadline = Number(env("WORKER_RENDER_DEADLINE_MS") ?? 720_000);
if (!Number.isFinite(deadline) || deadline <= 0) {
  note("error", `WORKER_RENDER_DEADLINE_MS is not a positive number (${env("WORKER_RENDER_DEADLINE_MS")}).`);
} else if (deadline >= QUEUE_LOCK_MS) {
  note(
    "error",
    `WORKER_RENDER_DEADLINE_MS (${deadline}ms) is not under the queue's 15-minute lock.`,
    "A job that outlives its lock is re-claimed and rendered again, concurrently, by every worker in turn — each holding the memory.",
  );
}

/* ── Choices worth stating out loud ───────────────────────────────────────── */

for (const name of ["R2_PRIVATE", "DEFAULT_DOWNLOAD"]) {
  const value = env(name);
  if (value && !["1", "0", "true", "false", "yes", "no", "on", "off"].includes(value.toLowerCase())) {
    note("error", `${name}=${value} is neither true nor false.`, "It is read as a flag and will stop the boot rather than guess.");
  }
}

const example = env("EXAMPLE_SLUG");
if (example && !/^[a-z0-9]{4,32}$/.test(example)) {
  note("warning", `EXAMPLE_SLUG=${example} is not a slug.`, "The landing page's example button will simply be hidden.");
}

/* ── Report ───────────────────────────────────────────────────────────────── */

const errors = problems.filter((p) => p.level === "error");
const warnings = problems.filter((p) => p.level === "warning");

console.log(`\n  preflight — NODE_ENV=${env("NODE_ENV") ?? "(unset)"}, storage=${driver ?? "(unresolved)"}\n`);
for (const { level, message, detail } of [...errors, ...warnings]) {
  console.log(`  ${level === "error" ? "✗" : "!"} ${message}`);
  if (detail) console.log(`      ${detail}`);
}

if (errors.length === 0 && warnings.length === 0) console.log("  ✓ nothing to say about this environment.\n");
else console.log(`\n  ${errors.length} error(s), ${warnings.length} warning(s)\n`);

process.exit(errors.length > 0 ? 1 : 0);
