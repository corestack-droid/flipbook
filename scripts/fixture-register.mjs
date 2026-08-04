/**
 * Register an ingested fixture so it can be served, and give it overlays.
 *
 *   node scripts/fixture-register.mjs --slug qnss8zkv --pages 60 --title "Long 60"
 *   node scripts/fixture-register.mjs --slug ovl60fix1 --pages 60 --overlays
 *
 * `npm run ingest` writes pages and a manifest to disk and stops there — deliberately, it
 * is a tool for looking at what a gnarly PDF produces. A book also needs a row before
 * anything will serve it, and the acceptance run needs that to happen the same way every
 * time, on a CI runner as much as here.
 *
 * Fixtures go in their own workspace. Never a real one: an earlier session put a test file
 * into a workspace someone was using, and the cost of that is not worth the convenience.
 *
 * Overlays are written through the HTTP endpoint rather than into the row, because the
 * endpoint writes the manifest too and the manifest is what the viewer reads. Setting the
 * column alone produces a book whose overlays exist in the database and nowhere a reader
 * can see them — which is exactly the wrong-looking-right state a fixture must not have.
 */
import { getDb, rows } from "@flipbook/db";
import { sql } from "drizzle-orm";

const arg = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")
    ? process.argv[i + 1]
    : fallback;
};
const has = (flag) => process.argv.includes(flag);

const slug = arg("--slug", null);
const pages = Number(arg("--pages", 0));
const title = arg("--title", `Fixture ${slug}`);
const workspace = arg("--workspace", "accepttest001");
const origin = arg("--origin", "http://localhost:3001");

if (!slug || !pages) {
  console.error(
    "usage: node scripts/fixture-register.mjs --slug <slug> --pages <n> [--title T]\n" +
      "                                        [--workspace W] [--overlays] [--origin URL]",
  );
  process.exit(1);
}

const db = await getDb();
const escape = (value) => String(value).replace(/'/g, "''");
await db.execute(
  sql.raw(`
  INSERT INTO books (slug, title, filename, page_count, workspace_id, status)
  VALUES ('${escape(slug)}', '${escape(title)}', '${escape(slug)}.pdf', ${pages}, '${escape(workspace)}', 'ready')
  ON CONFLICT (slug) DO UPDATE
    SET title = EXCLUDED.title, page_count = EXCLUDED.page_count,
        workspace_id = EXCLUDED.workspace_id, status = 'ready', updated_at = now()
`),
);
const [row] = rows(
  await db.execute(sql.raw(`SELECT slug, page_count, status FROM books WHERE slug = '${escape(slug)}'`)),
);
console.log(`  registered ${row.slug} · ${row.page_count} pages · ${row.status} · workspace ${workspace}`);

if (has("--overlays")) {
  /*
   * One of every kind that changes what a turn has to carry: an iframe, a hotspot that
   * jumps within the book, a hotspot that leaves it, and an image that opens larger. Spread
   * over three consecutive pages so a single spread holds more than one.
   */
  const byPage = {
    2: [
      {
        id: "ov-embed-1", kind: "embed", rect: [0.08, 0.12, 0.44, 0.34],
        label: "Embedded video", url: "https://www.youtube.com/watch?v=aqz-KE-bpKQ",
      },
      {
        id: "ov-link-1", kind: "link", rect: [0.6, 0.7, 0.3, 0.08],
        label: "Jump to page 40", target: { type: "page", page: 39 },
      },
    ],
    3: [
      {
        id: "ov-img-1", kind: "image", rect: [0.1, 0.55, 0.35, 0.3],
        label: "Detail shot", url: `/assets/books/${slug}/pages/0009.screen.webp`,
      },
    ],
    4: [
      {
        id: "ov-link-2", kind: "link", rect: [0.15, 0.2, 0.4, 0.1],
        label: "External", target: { type: "url", url: "https://example.com/" },
      },
    ],
  };

  for (const [page, overlays] of Object.entries(byPage)) {
    const response = await fetch(`${origin}/api/books/${slug}/overlays`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ page: Number(page), overlays }),
    });
    if (!response.ok) {
      console.error(
        `  overlays on page ${page} refused: ${response.status} ${await response.text()}\n` +
          `  Is ${origin} serving, and is the book 'ready'?`,
      );
      process.exit(1);
    }
    const body = await response.json();
    console.log(`  page ${page}: ${body.overlays.map((o) => o.kind).join(", ")}`);
  }
}

process.exit(0);
