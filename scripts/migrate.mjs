/**
 * Apply the schema, once, on purpose.
 *
 * `getDb()` no longer bootstraps in production — see the note there. This is the
 * deliberate step: run it after provisioning a database and before the first
 * deploy, and again after any release that adds a table or a column.
 *
 * Idempotent. Every statement is `IF NOT EXISTS`, so running it twice is safe
 * and running it against an up-to-date database does nothing.
 */
process.env.DB_BOOTSTRAP = "1";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Refusing to guess which database to alter.");
  process.exit(1);
}
console.log("migrating %s", url.replace(/:\/\/[^@]*@/, "://***@"));

const { getDb, ensureSchema } = await import("@flipbook/db");
const db = await getDb();
await ensureSchema(db);
console.log("schema is up to date");
process.exit(0);
