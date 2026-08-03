/**
 * Publish the viewer bundle into `public/viewer/`.
 *
 * The viewer is a standalone artefact, not an app module — it gets iframed into
 * other people's sites and must be served as a plain, CDN-cacheable file rather
 * than compiled into the Next bundle.
 */
import { cp, mkdir, access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, "../../../packages/viewer/dist");
const target = resolve(here, "../public/viewer");

try {
  await access(dist);
} catch {
  console.error(
    "viewer bundle missing — run `npm run build --workspace packages/viewer` first",
  );
  process.exit(1);
}

await mkdir(target, { recursive: true });
for (const file of ["flipbook.js", "flipbook.css"]) {
  await cp(resolve(dist, file), resolve(target, file));
}
console.log("  viewer → public/viewer/");

/**
 * PDF.js, served from our own origin.
 *
 * Fetched only when a reader zooms, so it never enters the main bundle. It has
 * to be same-origin because embeds run under a strict CSP that blocks CDNs.
 */
const pdfjs = resolve(here, "../../../node_modules/pdfjs-dist/build");
const pdfTarget = resolve(target, "pdf");
await mkdir(pdfTarget, { recursive: true });
for (const file of ["pdf.min.mjs", "pdf.worker.min.mjs"]) {
  await cp(resolve(pdfjs, file), resolve(pdfTarget, file));
}
console.log("  pdfjs  → public/viewer/pdf/");
