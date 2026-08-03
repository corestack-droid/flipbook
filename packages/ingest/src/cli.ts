/**
 * Ingest a PDF straight to disk, no server involved.
 *
 *   npm run ingest -- <file.pdf> [outDir]
 *
 * Useful for eyeballing a manifest and for checking how a gnarly PDF behaves
 * before wiring it through the queue.
 */

import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { LocalStorage } from "@flipbook/core/drivers/local";
import { generateSlug } from "@flipbook/core/slug";
import { MuPdfRenderer } from "./renderer.js";

const [input, outDir = ".data/storage"] = process.argv.slice(2);

if (!input) {
  console.error("usage: npm run ingest -- <file.pdf> [outDir]");
  process.exit(1);
}

const source = await readFile(resolve(input));
const storage = new LocalStorage(resolve(outDir));
const bookId = generateSlug();

const started = Date.now();
let lastLogged = 0;

const manifest = await new MuPdfRenderer().render(source, storage, {
  bookId,
  title: basename(input, ".pdf"),
  includeSource: true,
  onProgress(done, total) {
    // Throttle so a 400-page book doesn't flood the terminal.
    if (done === total || Date.now() - lastLogged > 500) {
      lastLogged = Date.now();
      process.stdout.write(`\r  rendering ${done}/${total} pages`);
    }
  },
});

const elapsed = (Date.now() - started) / 1000;
const links = manifest.pages.reduce((n, p) => n + p.links.length, 0);
const internal = manifest.pages.reduce(
  (n, p) => n + p.links.filter((l) => l.target.type === "page").length,
  0,
);
const manifestKb = JSON.stringify(manifest).length / 1024;

console.log(`
  id          ${manifest.id}
  title       ${manifest.title ?? "(untitled)"}
  pages       ${manifest.pageCount}
  links       ${links}  (${internal} internal, ${links - internal} external)
  toc entries ${countToc(manifest.toc)}
  text layer  ${manifest.textUrl ? "yes" : "none (scanned?)"}
  manifest    ${manifestKb.toFixed(1)}KB  (${((manifestKb * 1024) / manifest.pageCount).toFixed(0)} B/page)
  elapsed     ${elapsed.toFixed(1)}s  (${(elapsed / manifest.pageCount).toFixed(2)}s/page)
  output      ${resolve(outDir)}/books/${bookId}/
`);

function countToc(entries: typeof manifest.toc): number {
  return entries.reduce(
    (n, e) => n + 1 + (e.children ? countToc(e.children) : 0),
    0,
  );
}
