import { resolve } from "node:path";
import type { Storage } from "./storage.js";

/**
 * Pick a storage driver from the environment.
 *
 * Absent R2 credentials the filesystem driver takes over, so a fresh checkout
 * runs with no cloud account at all. Production sets the R2 vars and nothing
 * else changes.
 */
export async function createStorage(): Promise<Storage> {
  const {
    R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY,
    R2_BUCKET,
    R2_PUBLIC_URL,
  } = process.env;

  if (
    R2_ACCOUNT_ID &&
    R2_ACCESS_KEY_ID &&
    R2_SECRET_ACCESS_KEY &&
    R2_BUCKET &&
    R2_PUBLIC_URL
  ) {
    const { R2Storage } = await import("./drivers/r2.js");
    return new R2Storage({
      accountId: R2_ACCOUNT_ID,
      accessKeyId: R2_ACCESS_KEY_ID,
      secretAccessKey: R2_SECRET_ACCESS_KEY,
      bucket: R2_BUCKET,
      publicUrl: R2_PUBLIC_URL.replace(/\/$/, ""),
    });
  }

  const { LocalStorage } = await import("./drivers/local.js");
  return new LocalStorage(
    resolve(process.env.STORAGE_DIR ?? ".data/storage"),
    process.env.ASSET_BASE_URL ?? "/assets",
  );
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
