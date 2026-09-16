/**
 * Build a synthetic PDF of N pages, for coverage that depends on length.
 *
 *   node scripts/fixture-pdf.mjs 60 .data/fixtures/long-60.pdf
 *   node scripts/fixture-pdf.mjs 12 .data/fixtures/dense-12.pdf --dense
 *
 * Some viewer behaviour is a function of how long a document is, and could not be tested
 * against the documents to hand — the longest ingested locally is 37 pages. The page-depth
 * strip scales with leaf count and caps; the built-page pool evicts at 24 entries; warming
 * looks two spreads ahead and behind. A comparison against the reference product's own 55-page copy of
 * the same magazine was thrown out for exactly this reason: our 37 pages made its thicker
 * stack look like a rendering difference when it was a page-count difference.
 *
 * Synthetic, and worth being precise about what that does and does not buy. Each page is a
 * numbered card with a distinct hue, which is enough to tell pages apart by eye and in a
 * screenshot diff, and enough to exercise everything that scales with page count. It is not
 * a substitute for a real document on image decode, raster cost or text extraction: the
 * pages carry almost no ink. Use a real PDF to measure those.
 *
 * `--dense` is the answer to the middle one of those three. A flat fill is nearly free to
 * decode — it compresses to almost nothing and expands in a straight line — so a fixture
 * made of coloured rectangles will report that image decoding costs nothing no matter how
 * badly the viewer handles it. That is how a 22-27ms decode inside every turn went unseen
 * by a green acceptance run.
 *
 * So `--dense` lays down a mosaic of fractal value noise: several octaves summed, which
 * gives the smooth-with-detail structure a photograph has, rather than the white noise that
 * would be a pathological worst case for the encoder and a realistic case for nothing. The
 * result compresses like a photograph and decodes like one. Seeded, so the same page always
 * produces the same bytes and a screenshot diff stays meaningful.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const dense = process.argv.includes("--dense");
const positional = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const pages = Number(positional[0] ?? 60);
const out = resolve(
  positional[1] ?? `.data/fixtures/${dense ? "dense" : "long"}-${pages}.pdf`,
);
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

  const contents = dense ? densePage(n, label) : [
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

/**
 * A page with a photograph's worth of detail in it.
 *
 * Drawn as a mosaic of small filled cells rather than an embedded raster, so the fixture
 * stays a single self-contained script with no binary assets to keep in the repo. The cell
 * is 7pt, which at the 1600px screen variant lands near a 19px block — fine enough that the
 * encoder cannot flatten it into regions, coarse enough that the content stream stays a few
 * hundred KB rather than several MB.
 */
function densePage(n, label) {
  const CELL = 7;
  const cols = Math.ceil(WIDTH / CELL);
  const rows = Math.ceil(HEIGHT / CELL);
  const ops = [];

  // A hue per page as before, so a dense page is still identifiable at a glance and two
  // neighbouring pages never look alike in a diff.
  const [br, bg, bb] = hue(((n * 137) % 360) / 360);

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      // Three octaves: the first gives broad shapes, the last gives grain. Summed with
      // halving amplitude, which is what makes it read as texture instead of static.
      const v =
        fbm(x * 0.055, y * 0.055, n) * 0.6 +
        fbm(x * 0.17, y * 0.17, n + 91) * 0.28 +
        fbm(x * 0.51, y * 0.51, n + 313) * 0.12;
      // Modulated around the page's hue rather than greyscale, so each page keeps its
      // identity and the fold's shading still has saturated area to cross.
      const r = clamp01(br * (0.45 + v * 1.1));
      const g = clamp01(bg * (0.45 + v * 1.1));
      const b = clamp01(bb * (0.45 + v * 1.1));
      ops.push(
        `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`,
        `${x * CELL} ${y * CELL} ${CELL} ${CELL} re f`,
      );
    }
  }

  // The number stays legible on top, for the same reason it exists on the plain fixture:
  // a screenshot of page 24 must not be mistakable for page 25.
  ops.push(
    `1 1 1 rg`,
    `${WIDTH / 2 - 110} 360 220 190 re f`,
    `BT 0.1 0.1 0.1 rg /F1 150 Tf ${WIDTH / 2 - 42 * label.length} 420 Td (${label}) Tj ET`,
    `BT 1 1 1 rg /F1 20 Tf 40 60 Td (dense fixture · page ${label}) Tj ET`,
  );
  return ops.join("\n");
}

/** Declared, not assigned to a `const`: `densePage` runs before this line is reached. */
function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

/** Value noise with smooth interpolation — deterministic in (x, y, seed). */
function fbm(x, y, seed) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  // Smoothstep, so cells blend into shapes instead of tiling visibly.
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = rand(xi, yi, seed);
  const b = rand(xi + 1, yi, seed);
  const c = rand(xi, yi + 1, seed);
  const d = rand(xi + 1, yi + 1, seed);
  return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
}

/** Hash three integers to 0..1. No PRNG state, so any cell can be computed alone. */
function rand(x, y, seed) {
  let h = (x * 374761393 + y * 668265263 + seed * 2147483647) | 0;
  h = (h ^ (h >>> 13)) * 1274126177;
  h = h ^ (h >>> 16);
  return ((h >>> 0) % 100000) / 100000;
}

/** HSL at full saturation, mid lightness, as RGB in 0..1. */
function hue(h) {
  const f = (n) => {
    const k = (n + h * 12) % 12;
    return 0.6 - 0.35 * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}
