import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The brake on guessing, against a real engine.
 *
 * It moved out of a `Map` and into Postgres so that it applies to the deployment
 * rather than to one process of it, and that move is exactly the kind that passes
 * review and fails in production: the SQL is the whole implementation now, so a
 * mocked database would test nothing. PGlite is real Postgres, already a
 * dependency, and starts empty — `getDb` applies the schema to it on first use.
 *
 * Isolated deliberately. `DATABASE_URL` is cleared before anything imports the
 * database module, because a developer with one exported in their shell would
 * otherwise have this write attempt rows into whatever it names.
 */
delete process.env.DATABASE_URL;
const dir = mkdtempSync(join(tmpdir(), "flipbook-attempts-"));
process.env.PGLITE_DIR = dir;

const { sql } = await import("drizzle-orm");
const { getDb, rows } = await import("@flipbook/db");
const { clearAttempts, recordAttempt, tooManyAttempts } = await import("./protect.js");

after(() => rmSync(dir, { recursive: true, force: true }));

/** Eight is the ceiling; the eighth failure is what closes the gate. */
const MAX = 8;

test("a client is stopped at the ceiling and not before", async () => {
  const key = "book1:203.0.113.7";
  for (let i = 0; i < MAX - 1; i++) {
    assert.equal(await tooManyAttempts(key), false, `stopped early, at attempt ${i + 1}`);
    await recordAttempt(key);
  }
  // Seven failures in, the eighth attempt is still allowed to be made.
  assert.equal(await tooManyAttempts(key), false);
  await recordAttempt(key);
  assert.equal(await tooManyAttempts(key), true);
});

test("one guesser cannot lock out another reader of the same book", async () => {
  // The property the per-client key exists for: a per-book counter would make
  // eight wrong guesses a denial of service against everybody with the password.
  assert.equal(await tooManyAttempts("book1:198.51.100.2"), false);
});

test("the password brake and the lead form do not share a pedal", async () => {
  const key = "book2:203.0.113.9";
  for (let i = 0; i < MAX; i++) await recordAttempt(key, "lead");
  assert.equal(await tooManyAttempts(key, "lead"), true);
  assert.equal(await tooManyAttempts(key, "unlock"), false);
});

test("a correct password clears the slate", async () => {
  const key = "book3:203.0.113.11";
  for (let i = 0; i < MAX; i++) await recordAttempt(key);
  assert.equal(await tooManyAttempts(key), true);
  await clearAttempts(key);
  assert.equal(await tooManyAttempts(key), false);
});

test("failures outside the window stop counting", async () => {
  const key = "book4:203.0.113.13";
  const db = await getDb();
  // Written straight in with an old timestamp: the window is a minute, and a test
  // that waited one would be a test nobody runs.
  for (let i = 0; i < MAX * 2; i++) {
    await db.execute(
      sql`INSERT INTO attempts (scope, key, at) VALUES ('unlock', ${key}, now() - interval '5 minutes')`,
    );
  }
  assert.equal(await tooManyAttempts(key), false);

  // And the prune on the next real failure clears them out rather than letting the
  // table grow for a client that keeps coming back.
  await recordAttempt(key);
  // `rows` rather than `.rows`: the two drivers disagree about the shape, and
  // reading it directly is how code silently returns nothing under the other one.
  const [counted] = rows<{ n: string }>(
    await db.execute(sql`SELECT count(*) AS n FROM attempts WHERE key = ${key}`),
  );
  assert.equal(Number(counted.n), 1);
});
