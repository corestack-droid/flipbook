/**
 * Apply the schema, once, on purpose.
 *
 * `getDb()` no longer bootstraps in production — see the note there. This is the
 * deliberate step: run it after provisioning a database and before the first
 * deploy, and again after any release that adds a table or a column.
 *
 * Idempotent. The baseline is all `IF NOT EXISTS`, and the ordered migrations after it
 * are each recorded once applied — so running this twice is safe, and running it against
 * an up-to-date database does nothing and says so.
 */
process.env.DB_BOOTSTRAP = "1";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. Refusing to guess which database to alter.");
  process.exit(1);
}
console.log("migrating %s", url.replace(/:\/\/[^@]*@/, "://***@"));

const { getDb, migrate } = await import("@flipbook/db");
const db = await getDb();
const applied = await migrate(db);
console.log(
  applied.length > 0
    ? `applied ${applied.length} migration${applied.length === 1 ? "" : "s"}: ${applied.join(", ")}`
    : "schema is up to date",
);
process.exit(0);
