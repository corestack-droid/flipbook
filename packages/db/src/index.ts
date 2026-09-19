import { drizzle as drizzlePg } from "drizzle-orm/postgres-js";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import * as schema from "./schema.js";

export * from "./schema.js";
export { MIGRATIONS, applyMigrations, type Migration } from "./migrations.js";

export type Database =
  | ReturnType<typeof drizzlePg<typeof schema>>
  | ReturnType<typeof drizzlePglite<typeof schema>>;

/**
 * Cached on globalThis rather than in module scope.
 *
 * Next's dev server re-evaluates modules on every hot reload; a module-scoped
 * cache would open a second PGlite handle on the same data directory each time
 * and deadlock on the file lock.
 */
const cache = globalThis as typeof globalThis & {
  __flipbookDb?: Database;
  __flipbookDbReady?: Promise<Database>;
};

/**
 * One database, two drivers.
 *
 * Set DATABASE_URL for a real Postgres — this is what both `npm run dev` and
 * `npm run worker` do, and it is required for anything involving the queue.
 *
 * PGlite is the fallback: real Postgres compiled to WASM, running in-process
 * with no service to start. It is ideal for tests and single-process tooling,
 * but it is **embedded and single-writer** — two processes cannot share one
 * data directory. The web app and the render worker are deliberately separate
 * processes, so under PGlite they would each get an isolated database and the
 * worker would poll forever without ever seeing a job.
 */
export async function getDb(): Promise<Database> {
  if (cache.__flipbookDb) return cache.__flipbookDb;

  // Concurrent callers must share one initialisation, not race to create two.
  cache.__flipbookDbReady ??= (async () => {
    const url = process.env.DATABASE_URL;
    let db: Database;

    if (url) {
      const postgres = (await import("postgres")).default;
      db = drizzlePg(
        postgres(url, {
          max: 8,
          /*
           * Swallow the notices the schema bootstrap produces, keep everything else.
           *
           * `ensureSchema` is all `IF NOT EXISTS`, so every run against an existing database
           * emits one NOTICE per object — "relation books already exists, skipping" and a
           * dozen more. The driver prints them by default, which buries anything worth
           * reading and would have made CI logs mostly noise. Only that one benign code is
           * dropped: a NOTICE about anything else, and every warning and error, still prints.
           */
          onnotice: (notice) => {
            if (notice.code !== "42P07" && notice.code !== "42701") console.warn(notice);
          },
        }),
        { schema },
      );
    } else {
      const { PGlite } = await import("@electric-sql/pglite");
      const dir = process.env.PGLITE_DIR ?? ".data/pg";
      console.warn(
        "[db] DATABASE_URL is unset — falling back to PGlite at %s.\n" +
          "     PGlite is single-writer and cannot be shared between processes,\n" +
          "     so the render queue will not work. Set DATABASE_URL for that.",
        dir,
      );
      db = drizzlePglite(new PGlite(dir), { schema });
    }

    // Bootstrapping on boot is a development convenience, not a deploy
    // strategy: it means every cold start issues DDL against a live database,
    // and a rolling deploy of a new version would alter tables under the old
    // one. In production the schema is applied once, deliberately, by
    // `npm run db:migrate`.
    if (process.env.NODE_ENV !== "production" || process.env.DB_BOOTSTRAP === "1") {
      await migrate(db);
    }

    cache.__flipbookDb = db;
    return db;
  })();

  return cache.__flipbookDbReady;
}

/**
 * Normalise a raw `db.execute` result to rows.
 *
 * The two drivers disagree: postgres-js returns an array-like `RowList`, PGlite
 * returns `{ rows }`. Code that works against one silently returns nothing
 * against the other — the same shape of trap as `RETURNING *` handing back
 * snake_case columns.
 */
export function rows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const maybe = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(maybe) ? (maybe as T[]) : [];
}

/**
 * Create the schema if it is not there yet.
 *
 * PGlite starts empty on a fresh checkout, and requiring a migration step
 * before the first upload works would defeat the point of a zero-setup dev
 * loop. Against a real Postgres, use `drizzle-kit push` / proper migrations
 * instead — this is idempotent either way.
 */
/**
 * Bring a database fully up to date: the baseline, then the ordered history.
 *
 * The only thing anything outside this package should call. Splitting them was how the
 * gap appeared in the first place — `ensureSchema` is idempotent and additive, so it was
 * easy to keep reaching for it and never notice there was nowhere to put a change that
 * had to alter something.
 */
export async function migrate(db: Database): Promise<string[]> {
  await ensureSchema(db);
  const { applyMigrations } = await import("./migrations.js");
  return applyMigrations(db);
}

export async function ensureSchema(db: Database): Promise<void> {
  const { sql } = await import("drizzle-orm");

  // One statement per call: both drivers run these through the extended query
  // protocol, which rejects multi-statement strings. The `DO $$` block contains
  // its own semicolons, so this list cannot be produced by splitting a script.
  const statements = [
    `DO $$ BEGIN
       CREATE TYPE book_status AS ENUM ('pending','processing','ready','failed');
     EXCEPTION WHEN duplicate_object THEN NULL; END $$`,

    `CREATE TABLE IF NOT EXISTS books (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       slug text NOT NULL UNIQUE,
       owner_id uuid,
       workspace_id text,
       expires_at timestamptz,
       title text,
       subtitle text,
       filename text,
       page_count integer,
       theme jsonb,
       status book_status NOT NULL DEFAULT 'pending',
       error text,
       created_at timestamptz NOT NULL DEFAULT now(),
       updated_at timestamptz NOT NULL DEFAULT now()
     )`,

    // Added after books shipped, so the column may be missing on an existing
    // database that `CREATE TABLE IF NOT EXISTS` will not touch.
    `ALTER TABLE books ADD COLUMN IF NOT EXISTS workspace_id text`,
    `ALTER TABLE books ADD COLUMN IF NOT EXISTS password_hash text`,
    `ALTER TABLE books ADD COLUMN IF NOT EXISTS overlays jsonb`,
    `ALTER TABLE books ADD COLUMN IF NOT EXISTS lead_gate jsonb`,
    `ALTER TABLE books ADD COLUMN IF NOT EXISTS toc jsonb`,
    `CREATE TABLE IF NOT EXISTS leads (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       book_id uuid NOT NULL REFERENCES books(id) ON DELETE CASCADE,
       name text,
       email text NOT NULL,
       referrer text,
       created_at timestamptz NOT NULL DEFAULT now()
     )`,
    `CREATE INDEX IF NOT EXISTS leads_book_idx ON leads (book_id, created_at)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS leads_book_email_idx ON leads (book_id, email)`,
    `CREATE INDEX IF NOT EXISTS books_owner_idx ON books (owner_id)`,
    `CREATE INDEX IF NOT EXISTS books_workspace_idx ON books (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS books_expires_idx ON books (expires_at)`,

    `CREATE TABLE IF NOT EXISTS render_jobs (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       book_id uuid NOT NULL REFERENCES books(id) ON DELETE CASCADE,
       status book_status NOT NULL DEFAULT 'pending',
       attempts integer NOT NULL DEFAULT 0,
       progress integer NOT NULL DEFAULT 0,
       total integer,
       error text,
       locked_at timestamptz,
       run_after timestamptz NOT NULL DEFAULT now(),
       created_at timestamptz NOT NULL DEFAULT now()
     )`,

    `CREATE INDEX IF NOT EXISTS jobs_claim_idx ON render_jobs (status, run_after)`,

    `CREATE TABLE IF NOT EXISTS book_events (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       book_id uuid NOT NULL REFERENCES books(id) ON DELETE CASCADE,
       session_id text NOT NULL,
       page integer,
       kind text NOT NULL,
       dwell_ms integer,
       referrer text,
       created_at timestamptz NOT NULL DEFAULT now()
     )`,

    `CREATE INDEX IF NOT EXISTS events_book_idx ON book_events (book_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS events_session_idx ON book_events (session_id)`,

    `CREATE TABLE IF NOT EXISTS templates (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       owner_id uuid,
       workspace_id text,
       name text NOT NULL,
       theme jsonb NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now()
     )`,

    `CREATE INDEX IF NOT EXISTS templates_owner_idx ON templates (owner_id)`,
    `CREATE INDEX IF NOT EXISTS templates_workspace_idx ON templates (workspace_id)`,

    `CREATE TABLE IF NOT EXISTS users (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       email text NOT NULL UNIQUE,
       created_at timestamptz NOT NULL DEFAULT now()
     )`,

    `CREATE TABLE IF NOT EXISTS login_tokens (
       token text PRIMARY KEY,
       email text NOT NULL,
       expires_at timestamptz NOT NULL,
       used_at timestamptz,
       created_at timestamptz NOT NULL DEFAULT now()
     )`,

    `CREATE INDEX IF NOT EXISTS login_tokens_email_idx ON login_tokens (email, created_at)`,

    `CREATE TABLE IF NOT EXISTS sessions (
       token text PRIMARY KEY,
       user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       expires_at timestamptz NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now()
     )`,

    `CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id)`,

    /*
     * After `CREATE TABLE sessions`, and that ordering is the whole point.
     *
     * It was written up with the other `ADD COLUMN IF NOT EXISTS` statements, two
     * hundred lines before the table it alters — which works on every database
     * that already has a sessions table, and is why it survived: nobody creating
     * a fresh one noticed. On a genuinely empty database it raises
     * `relation "sessions" does not exist` and takes the whole of `ensureSchema`
     * down with it, so `npm run db:migrate` — step one of a first deploy — could
     * not create a database from nothing. `IF NOT EXISTS` guards the column; only
     * the position guards the table.
     */
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS rotated_at timestamptz NOT NULL DEFAULT now()`,

    `CREATE TABLE IF NOT EXISTS attempts (
       id bigserial PRIMARY KEY,
       scope text NOT NULL,
       key text NOT NULL,
       at timestamptz NOT NULL DEFAULT now()
     )`,

    `CREATE INDEX IF NOT EXISTS attempts_scope_key_idx ON attempts (scope, key, at)`,
  ];

  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
}
