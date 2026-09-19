import { resolve } from "node:path";
import type { Storage } from "./storage.js";

/**
 * Read a boolean from the environment.
 *
 * Deliberately strict about what counts as false. `R2_PRIVATE=false` meaning "on"
 * because the string is non-empty is the kind of thing that is discovered in
 * production, on the one setting whose whole job is to keep a document private.
 */
export function flag(name: string, fallback = false): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === undefined || value === "") return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(`${name} must be true or false, not ${JSON.stringify(value)}`);
}

/** The four that name a bucket and prove you may write to it. */
const R2_CREDENTIALS = [
  "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET",
] as const;

/**
 * Which driver the environment selects, and why — without constructing anything.
 *
 * Shared by `createStorage`, the health probe and the preflight check so that all
 * three agree about what "configured" means. They disagreed once: the probe
 * reported `filesystem` cheerfully while the app was meant to be on R2, which is
 * the same symptom as the bucket being unreachable and a different cause.
 */
export type StorageDriver = "r2" | "r2-private" | "filesystem";

export function storageDriver(): StorageDriver {
  const present = R2_CREDENTIALS.filter((name) => process.env[name]);

  if (present.length === 0) return "filesystem";

  /*
   * Partial configuration is refused rather than ignored.
   *
   * It used to fall through to the filesystem, which is the worst available
   * behaviour: the worker writes rendered pages to a container's local disk, the
   * web app looks for them in a bucket, every book 404s its own pages, and
   * nothing anywhere says "storage is misconfigured". A typo in one of five
   * variable names was enough. Now it stops at boot, naming what is missing.
   */
  if (present.length < R2_CREDENTIALS.length) {
    const missing = R2_CREDENTIALS.filter((name) => !process.env[name]);
    throw new Error(
      `R2 storage is half-configured: ${present.join(", ")} set, ${missing.join(", ")} missing. ` +
        `Set all of ${R2_CREDENTIALS.join(", ")}, or none of them to use the filesystem.`,
    );
  }

  if (flag("R2_PRIVATE")) return "r2-private";

  if (!process.env.R2_PUBLIC_URL) {
    throw new Error(
      "R2_PUBLIC_URL is required unless R2_PRIVATE is set. It is the hostname the bucket " +
        "serves assets on; with R2_PRIVATE the app serves them instead and the bucket stays closed.",
    );
  }
  return "r2";
}

/**
 * Pick a storage driver from the environment.
 *
 * Absent R2 credentials the filesystem driver takes over, so a fresh checkout
 * runs with no cloud account at all. Production sets the R2 vars and nothing
 * else changes.
 *
 * **`R2_PRIVATE` is what makes a password mean something.** Without it, page
 * images are served by the bucket on its own hostname, where this app cannot
 * check a cookie — so a protected book's pages sit on URLs that are unguessable
 * but public, and a password guards the page rather than the pages. With it, the
 * bucket keeps the bytes and never serves them: every asset URL points at
 * `/assets/*` on this app, which checks the book's password before reading the
 * object. That costs a hop and the egress R2 would otherwise have given away, and
 * it is the only configuration in which a password is a gate rather than a sign.
 */
export async function createStorage(): Promise<Storage> {
  const driver = storageDriver();

  if (driver === "r2" || driver === "r2-private") {
    const { R2Storage } = await import("./drivers/r2.js");
    return new R2Storage({
      accountId: process.env.R2_ACCOUNT_ID!,
      accessKeyId: process.env.R2_ACCESS_KEY_ID!,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      bucket: process.env.R2_BUCKET!,
      // In private mode the "public" URL is this app's own asset route, which is
      // the gate. The driver does not care which it is handed: it builds URLs and
      // never fetches them.
      publicUrl:
        driver === "r2-private"
          ? assetBaseUrl()
          : process.env.R2_PUBLIC_URL!.replace(/\/$/, ""),
    });
  }

  const { LocalStorage } = await import("./drivers/local.js");
  return new LocalStorage(resolve(process.env.STORAGE_DIR ?? ".data/storage"), assetBaseUrl());
}

/** Where the app serves storage from, for both the filesystem and private R2. */
export function assetBaseUrl(): string {
  return (process.env.ASSET_BASE_URL ?? "/assets").replace(/\/$/, "");
}

/** Absolute origin for share links, OG tags and embed codes. */
export function siteUrl(): string {
  return (
    process.env.SITE_URL ??
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null) ??
    "http://localhost:3000"
  ).replace(/\/$/, "");
}

/**
 * Whether a newly rendered book offers its source PDF to readers.
 *
 * Off by default, and that default is a deployment decision rather than a taste
 * one. Anyone can upload here without an account; the rendered pages are what
 * this product serves, and the original file is the thing that can carry a
 * payload — so a stranger's PDF is not redistributed by this app unless the
 * person who owns the book turns it on. `DEFAULT_DOWNLOAD=true` restores the old
 * behaviour for an install whose uploads are all trusted.
 */
export function sourceDownloadDefault(): boolean {
  return flag("DEFAULT_DOWNLOAD", false);
}

/**
 * The book the landing page offers as an example, if one is designated.
 *
 * Explicit rather than inferred. Picking "whatever book exists" would eventually
 * put somebody's private client document on the front page of the product, and
 * hardcoding a slug breaks the moment that book is deleted. Unset simply means no
 * example is offered, which is the right default for a fresh install.
 */
export function exampleSlug(): string | null {
  const slug = process.env.EXAMPLE_SLUG?.trim();
  return slug && /^[a-z0-9]{4,32}$/.test(slug) ? slug : null;
}
