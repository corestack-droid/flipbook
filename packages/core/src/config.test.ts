import { strict as assert } from "node:assert";
import { afterEach, test } from "node:test";
import { createStorage, flag, sourceDownloadDefault, storageDriver } from "./config.js";

/**
 * What the environment selects, and what it refuses to select.
 *
 * The interesting cases here are all failures. A storage misconfiguration does
 * not announce itself: the app keeps serving, the worker keeps rendering, and
 * every book 404s its own pages because the two processes are writing and
 * reading in different places. These tests are about the boot refusing rather
 * than the happy path working.
 */

const KEYS = [
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET",
  "R2_PUBLIC_URL",
  "R2_PRIVATE",
  "ASSET_BASE_URL",
  "DEFAULT_DOWNLOAD",
];
const saved = new Map(KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const r2 = (extra: Record<string, string> = {}) => {
  process.env.R2_ACCOUNT_ID = "acct";
  process.env.R2_ACCESS_KEY_ID = "key";
  process.env.R2_SECRET_ACCESS_KEY = "secret";
  process.env.R2_BUCKET = "flipbook";
  for (const [k, v] of Object.entries(extra)) process.env[k] = v;
};

const clear = () => {
  for (const key of KEYS) delete process.env[key];
};

test("no R2 variables at all means the filesystem", () => {
  clear();
  assert.equal(storageDriver(), "filesystem");
});

test("a half-configured bucket is refused, not quietly ignored", () => {
  clear();
  process.env.R2_ACCOUNT_ID = "acct";
  process.env.R2_BUCKET = "flipbook";
  assert.throws(() => storageDriver(), (error: Error) => {
    // The message has to name what is missing: this is read in a deploy log by
    // somebody who mistyped one variable out of five.
    assert.match(error.message, /R2_ACCESS_KEY_ID/);
    assert.match(error.message, /R2_SECRET_ACCESS_KEY/);
    return true;
  });
});

test("credentials without a public URL are refused unless the bucket is private", () => {
  clear();
  r2();
  assert.throws(() => storageDriver(), /R2_PUBLIC_URL is required/);

  process.env.R2_PRIVATE = "1";
  assert.equal(storageDriver(), "r2-private");
});

test("a private bucket addresses its assets through this app", async () => {
  clear();
  r2({ R2_PRIVATE: "true", R2_PUBLIC_URL: "https://assets.example.com" });
  const storage = await createStorage();
  // Even with a public URL still set from before the switch: the mode wins, or
  // the password gate it exists to serve is bypassed by the old hostname.
  assert.equal(storage.url("books/abc/pages/0000.screen.webp"), "/assets/books/abc/pages/0000.screen.webp");
});

test("a public bucket addresses its assets on its own hostname", async () => {
  clear();
  r2({ R2_PUBLIC_URL: "https://assets.example.com/" });
  const storage = await createStorage();
  assert.equal(
    storage.url("books/abc/pages/0000.screen.webp"),
    "https://assets.example.com/books/abc/pages/0000.screen.webp",
  );
});

test("a flag that is neither true nor false stops the boot", () => {
  clear();
  process.env.R2_PRIVATE = "maybe";
  assert.throws(() => flag("R2_PRIVATE"), /must be true or false/);
  // The one that matters: "false" must not read as "set, therefore on".
  process.env.R2_PRIVATE = "false";
  assert.equal(flag("R2_PRIVATE"), false);
});

test("the source PDF is not offered unless an install says so", () => {
  clear();
  assert.equal(sourceDownloadDefault(), false);
  process.env.DEFAULT_DOWNLOAD = "true";
  assert.equal(sourceDownloadDefault(), true);
});
