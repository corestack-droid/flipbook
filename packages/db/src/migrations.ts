import type { Database } from "./index.js";

/**
 * Schema changes that adding a column cannot express.
 *
 * `ensureSchema` creates everything a fresh database needs, and every statement in it is
 * `IF NOT EXISTS`, which is exactly why it can only ever *add*. It has no way to change a
 * column's type, add a constraint to a table that already has rows, backfill a value,
 * rename anything, or drop what is no longer used. Those are the changes that need to
 * happen once, in order, and never again — which is what this list is.
 *
 * The division of labour is deliberate:
 *
 * - **`ensureSchema` is the baseline.** It is what a brand-new database gets, and it is
 *   safe to run against an existing one. Adding a column stays a one-line change there.
 * - **This is the ordered history.** Anything that mutates what is already there goes
 *   here, runs once, and is recorded.
 *
 * No `drizzle-kit`. It generates SQL by diffing the schema, which means a codegen step, a
 * new dependency, and generated statements that still have to be read carefully before
 * they touch data — the review is the expensive part and it does not remove it. A list of
 * statements someone wrote on purpose is smaller, and it is honest about the fact that a
 * migration which moves data is a thing to be thought about rather than generated.
 *
 * Rules for adding one:
 *
 * - Give it an id that sorts. `0002_`, `0003_`. They run in array order regardless, but
 *   the id is what appears in the table and in a bug report.
 * - Never edit one that has shipped. It has already run somewhere; change it and the two
 *   databases disagree with no way to tell. Add another.
 * - Write it so it survives being run against a database that has already had the change
 *   applied by hand — `IF EXISTS`, `IF NOT EXISTS`, `WHERE` guards. Being recorded should
 *   not be the only thing standing between you and a failed deploy.
 */
export interface Migration {
  id: string;
  statements: string[];
}

export const MIGRATIONS: Migration[] = [
  /*
   * Nothing yet, and that is the honest state: every schema change so far has been an
   * addition, which the baseline handles. The machinery is here because the first change
   * that is *not* an addition should not also be the moment somebody invents a way to
   * run it.
   *
   * The shape, for whoever writes the first one:
   *
   * {
   *   id: "0002_books_title_not_null",
   *   statements: [
   *     `UPDATE books SET title = filename WHERE title IS NULL`,
   *     `ALTER TABLE books ALTER COLUMN title SET NOT NULL`,
   *   ],
   * },
   */
];

/** Where applied migrations are recorded. Created on first use. */
const LEDGER = `CREATE TABLE IF NOT EXISTS schema_migrations (
  id text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

/**
 * Apply whatever has not run yet, in order.
 *
 * Each migration is one transaction: a statement failing halfway leaves the database as
 * it was rather than half-migrated, and the ledger row is written inside the same
 * transaction, so "it ran" and "it is recorded" cannot come apart.
 *
 * Returns the ids applied, so the caller can say something useful rather than "done".
 */
export async function applyMigrations(db: Database): Promise<string[]> {
  const { sql } = await import("drizzle-orm");
  const { rows } = await import("./index.js");

  await db.execute(sql.raw(LEDGER));

  const done = new Set(
    rows<{ id: string }>(await db.execute(sql.raw(`SELECT id FROM schema_migrations`))).map(
      (row) => row.id,
    ),
  );

  const applied: string[] = [];
  for (const migration of MIGRATIONS) {
    if (done.has(migration.id)) continue;
    await db.transaction(async (tx) => {
      for (const statement of migration.statements) {
        await tx.execute(sql.raw(statement));
      }
      await tx.execute(
        sql.raw(`INSERT INTO schema_migrations (id) VALUES ('${migration.id.replace(/'/g, "''")}')`),
      );
    });
    applied.push(migration.id);
  }
  return applied;
}
