import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/pglite";
import { sql } from "drizzle-orm";
import { PGlite } from "@electric-sql/pglite";
import { applyMigrations, MIGRATIONS, type Migration } from "./migrations.js";
import { migrate, rows, type Database } from "./index.js";

/**
 * Against a real Postgres, not a mock.
 *
 * PGlite is already a dependency — it is the fallback when `DATABASE_URL` is unset — so
 * this runs the actual statements through an actual engine. A mocked `execute` would
 * confirm the runner's bookkeeping and nothing about whether a migration works, which is
 * the half that matters.
 */
async function fresh(): Promise<{ db: Database; close: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "flipbook-migrations-"));
  const client = new PGlite(dir);
  const db = drizzle(client) as unknown as Database;
  return {
    db,
    // Awaited by every caller. Dropping the promise let the engine keep working after
    // the test had ended, which node's runner reports as a failure of the whole file
    // even when every assertion in it passed.
    close: async () => {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const ids = async (db: Database) =>
  rows<{ id: string }>(await db.execute(sql.raw(`SELECT id FROM schema_migrations ORDER BY id`))).map(
    (r) => r.id,
  );

test("the ledger is created on first use", async () => {
  const { db, close } = await fresh();
  try {
    await applyMigrations(db);
    assert.deepEqual(await ids(db), MIGRATIONS.map((m) => m.id));
  } finally {
    await close();
  }
});

test("a migration runs once and is recorded", async () => {
  const { db, close } = await fresh();
  try {
    const one: Migration = {
      id: "9001_test_table",
      statements: [`CREATE TABLE probe (n integer)`, `INSERT INTO probe (n) VALUES (1)`],
    };
    MIGRATIONS.push(one);
    try {
      assert.deepEqual(await applyMigrations(db), ["9001_test_table"]);
      // Running again applies nothing — the insert would have run twice otherwise, which
      // is the failure mode a ledger exists to prevent.
      assert.deepEqual(await applyMigrations(db), []);
      const [row] = rows<{ count: string }>(
        await db.execute(sql.raw(`SELECT count(*)::int AS count FROM probe`)),
      );
      assert.equal(Number(row.count), 1);
      assert.ok((await ids(db)).includes("9001_test_table"));
    } finally {
      MIGRATIONS.pop();
    }
  } finally {
    await close();
  }
});

test("a failing migration leaves nothing behind", async () => {
  const { db, close } = await fresh();
  try {
    const broken: Migration = {
      id: "9002_broken",
      statements: [
        `CREATE TABLE half (n integer)`,
        // Valid SQL, guaranteed to fail: the table does not exist.
        `INSERT INTO nowhere (n) VALUES (1)`,
      ],
    };
    MIGRATIONS.push(broken);
    try {
      await assert.rejects(() => applyMigrations(db));
      // The first statement must have been rolled back with the second, or the next
      // attempt fails on "table already exists" and the migration can never succeed.
      const existing = rows<{ n: string }>(
        await db.execute(
          sql.raw(`SELECT to_regclass('public.half') IS NOT NULL AS n`),
        ),
      );
      assert.equal(String(existing[0]?.n), "false");
      // And it must not be recorded, or it would be skipped for ever.
      assert.ok(!(await ids(db)).includes("9002_broken"));
    } finally {
      MIGRATIONS.pop();
    }
  } finally {
    await close();
  }
});

test("migrations run in order", async () => {
  const { db, close } = await fresh();
  try {
    // The second depends on the first having happened, so a runner that reordered them
    // — or ran them concurrently — fails here rather than silently in production.
    MIGRATIONS.push(
      { id: "9003_a", statements: [`CREATE TABLE ordered (n integer)`] },
      { id: "9004_b", statements: [`ALTER TABLE ordered ADD COLUMN m integer`] },
    );
    try {
      assert.deepEqual(await applyMigrations(db), ["9003_a", "9004_b"]);
    } finally {
      MIGRATIONS.pop();
      MIGRATIONS.pop();
    }
  } finally {
    await close();
  }
});

test("an id with an apostrophe cannot break the ledger insert", async () => {
  const { db, close } = await fresh();
  try {
    MIGRATIONS.push({ id: "9005_o'brien", statements: [`SELECT 1`] });
    try {
      assert.deepEqual(await applyMigrations(db), ["9005_o'brien"]);
      assert.ok((await ids(db)).includes("9005_o'brien"));
    } finally {
      MIGRATIONS.pop();
    }
  } finally {
    await close();
  }
});

/**
 * The baseline, against a database that has nothing in it at all.
 *
 * Everything else in this file starts from `applyMigrations`, which assumes the
 * schema is already there — and that assumption is what hid a broken first
 * deploy for a release. `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS
 * rotated_at` sat with the other `ADD COLUMN` statements, two hundred lines
 * before `CREATE TABLE sessions`, so `ensureSchema` raised `relation "sessions"
 * does not exist` on an empty database and succeeded on every database that
 * already existed. Which is to say: on every machine anyone tried it on, and not
 * on the one that matters — the new one, on the day of the deploy.
 *
 * `IF NOT EXISTS` makes a statement safe to repeat; it does not make it safe to
 * run out of order. Only running it on nothing proves that.
 */
test("a fresh database can be created from nothing", async () => {
  const { db, close } = await fresh();
  try {
    await migrate(db);

    const tables = rows<{ table_name: string }>(
      await db.execute(
        sql.raw(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`),
      ),
    ).map((row) => row.table_name);

    for (const table of [
      "books",
      "render_jobs",
      "book_events",
      "leads",
      "templates",
      "users",
      "login_tokens",
      "sessions",
      "attempts",
    ]) {
      assert.ok(tables.includes(table), `${table} was not created`);
    }

    // The column whose statement was in the wrong place.
    const columns = rows<{ column_name: string }>(
      await db.execute(
        sql.raw(
          `SELECT column_name FROM information_schema.columns WHERE table_name = 'sessions'`,
        ),
      ),
    ).map((row) => row.column_name);
    assert.ok(columns.includes("rotated_at"));

    // Idempotent: the second run is what a redeploy does.
    await migrate(db);
  } finally {
    await close();
  }
});
