import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Cache-busted URLs for the viewer bundle.
 *
 * The bundle is served from `public/` as a plain file, so browsers cache it
 * indefinitely and by name only. Rebuild it and a client can end up running old
 * JavaScript against new CSS — which renders as a blank book rather than an
 * error, and costs an hour to diagnose. Hashing the contents into the query
 * makes a stale pairing impossible.
 */
function hash(file: string): string {
  try {
    const bytes = readFileSync(join(process.cwd(), "public", "viewer", file));
    return createHash("sha1").update(bytes).digest("hex").slice(0, 8);
  } catch {
    // Bundle not built yet; the copy step will fail loudly on its own.
    return "dev";
  }
}

// Computed once per server start — the bundle cannot change under a running
// process without a rebuild, which restarts it.
const scriptHash = hash("flipbook.js");
const styleHash = hash("flipbook.css");

export const viewerScript = `/viewer/flipbook.js?v=${scriptHash}`;
export const viewerStyles = `/viewer/flipbook.css?v=${styleHash}`;
