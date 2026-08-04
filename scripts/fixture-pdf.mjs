/**
 * Build a synthetic PDF of N pages, for coverage that depends on length.
 *
 *   node scripts/fixture-pdf.mjs 60 .data/fixtures/long-60.pdf
 *
 * Some viewer behaviour is a function of how long a document is, and could not be tested
 * against the documents to hand — the longest ingested locally is 37 pages. The page-depth
 * strip scales with leaf count and caps; the built-page pool evicts at 24 entries; warming
 * looks two spreads ahead and behind. A comparison against Heyzine's own 55-page copy of
 * the same magazine was thrown out for exactly this reason: our 37 pages made its thicker
 * stack look like a rendering difference when it was a page-count difference.
 *
 * Synthetic, and worth being precise about what that does and does not buy. Each page is a
 * numbered card with a distinct hue, which is enough to tell pages apart by eye and in a
 * screenshot diff, and enough to exercise everything that scales with page count. It is not
 * a substitute for a real document on image decode, raster cost or text extraction: the
 * pages carry almost no ink. Use a real PDF to measure those.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const pages = Number(process.argv[2] ?? 60);
const out = resolve(process.argv[3] ?? `.data/fixtures/long-${pages}.pdf`);
if (!Number.isInteger(pages) || pages < 1 || pages > 2000) {
  console.error("usage: node scripts/fixture-pdf.mjs <pages> [out.pdf]");
  process.exit(1);
}

const mupdf = await import("mupdf").then((m) => m.default ?? m);

const WIDTH = 595;
const HEIGHT = 842;
const doc = new mupdf.PDFDocument();
const font = doc.addSimpleFont(new mupdf.Font("Helvetica-Bold"));

for (let n = 1; n <= pages; n++) {
  const resources = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put("F1", font);
  resources.put("Font", fonts);

  // A hue per page, walked by a large step so neighbours never look alike — the point is
  // that a screenshot of page 24 cannot be mistaken for page 25.
  const [r, g, b] = hue(((n * 137) % 360) / 360);
  const label = String(n);
  const bandTop = HEIGHT - 160;

  const contents = [
    // Page field.
    `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`,
    `0 0 ${WIDTH} ${HEIGHT} re f`,
    // A white card, so the fold's shading has both a light and a saturated area to cross.
    `1 1 1 rg`,
    `60 200 ${WIDTH - 120} ${HEIGHT - 420} re f`,
    // A band along the top, giving the gutter and outer edges something to cut through.
    `${(r * 0.55).toFixed(3)} ${(g * 0.55).toFixed(3)} ${(b * 0.55).toFixed(3)} rg`,
    `0 ${bandTop} ${WIDTH} 160 re f`,
    // The number, twice: large on the card and small in the footer, so a partly folded page
    // still shows one of them.
    `BT 0.1 0.1 0.1 rg /F1 180 Tf ${WIDTH / 2 - 50 * label.length} 420 Td (${label}) Tj ET`,
    `BT 1 1 1 rg /F1 28 Tf 60 ${bandTop + 60} Td (page ${label} of ${pages}) Tj ET`,
    `BT 0.35 0.35 0.35 rg /F1 18 Tf 60 120 Td (synthetic fixture) Tj ET`,
  ].join("\n");

  const page = doc.addPage([0, 0, WIDTH, HEIGHT], 0, resources, contents);
  doc.insertPage(-1, page);
}

const buffer = doc.saveToBuffer("compress");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, buffer.asUint8Array());
console.log(`  ${pages} pages → ${out}  (${(buffer.getLength() / 1024).toFixed(0)}KB)`);

/** HSL at full saturation, mid lightness, as RGB in 0..1. */
function hue(h) {
  const f = (n) => {
    const k = (n + h * 12) % 12;
    return 0.6 - 0.35 * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}
