/**
 * Does a page survive the trip to the GPU and back unchanged?
 *
 * This began as §7's handover gate — is a page drawn through WebGL the same pixels as the page drawn
 * by the DOM — and that question retired with the DOM renderer. There is no handover left to be
 * seamless: one painter, no resting frame belonging to anyone else, nothing to flash between.
 *
 * What it measures is still worth measuring, and is the same measurement: a page raster goes in as a
 * texture, comes back through the mesh, and is compared against the browser's own decode of the same
 * file. That is now a *texture-pipeline* check — sRGB in, linear shading, sRGB out, one encode, no
 * doubled gamma — and it is the only thing standing between a subtly wrong colour pipeline and every
 * page in every book being drawn a few levels off with nothing to compare against.
 *
 * The thresholds keep their calibration for the same reason they were calibrated: dropping the sRGB
 * encode fails at 59.9% clustered, and the gamma-2.2 shortcut — 8 levels out — sails through the
 * clustered rule and is caught only by the worst-channel ceiling. Both measurements are recorded
 * beside the constants.
 *
 *   npm run curl:probe                 # real GPU, in a window
 *   npm run curl:probe -- --headless    # ANGLE
 *   npm run curl:probe -- --write       # keep the PNGs in .perf/curl-probe/
 *
 * The comparison is the clustered-pixel rule from `scripts/visual.mjs`, with the same constants.
 * Read the long comment there before changing either number: the tolerance is measured against
 * WebP's YUV round trip, not chosen, and the clustering is what separates a moved edge from raster
 * dither.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { arg, awaitProbe, bundle, has, launch, pages, serve } from "./curl-harness.mjs";

const HEADLESS = has("--headless");
const WRITE = has("--write");
const OUT = ".perf/curl-probe";

/** Same as visual.mjs. See the note there — measured against WebP's YUV floor. */
const CHANNEL_TOLERANCE = 24;
/**
 * Zero, and not the 0.0006 visual.mjs allows itself.
 *
 * That budget exists to absorb dither in soft gradients across a whole viewport of
 * chrome, shadow and background. This shot is one page, drawn from one decode, twice,
 * at 1:1 — there is nothing here for dither to happen to. Zero is what it should get; anything else
 * is a real disagreement about how a page's colour survives the GPU.
 */
const PIXEL_BUDGET = 0;
/**
 * The gate the clustered rule cannot be: worst single-channel difference.
 *
 * Both numbers here were measured by breaking the shader on purpose, because a gate
 * that has never failed is not known to work. Two bugs, run headless against this
 * page:
 *
 *   correct pipeline          worst 2   mean 0.02 (headless) / 0.20 (Metal)   0 clustered
 *   no linear→sRGB encode     worst 74  mean 21.6                            59.94% clustered
 *   gamma-2.2 instead of sRGB worst 8   mean 1.81                            0 clustered  ← passed
 *
 * The third line is the finding. `visual.mjs`'s clustered rule is calibrated to catch
 * a *moved edge* — it deliberately discards anything that is not connected, which is
 * what makes it immune to raster dither. A gamma approximation moves no edges: it
 * shifts the whole page by a couple of levels, uniformly, and sails through. That is
 * the exact defect this exists to prevent, and one the viewer has had reported before — a uniform
 * four-grey-level shift, back when there were two renderers to shift between.
 *
 * So the clustered share stays (it catches gross breakage and geometry), and the worst
 * channel carries the colour question. 3 is chosen because a correct sRGB round trip
 * through 8 bits cannot do worse than about 2 — one least-significant bit going in and
 * one coming out — while every wrong transfer function measured lands at 8 or above.
 * That is a real gap, not a tuned threshold. Do not raise it to make a shader pass.
 */
const WORST_CHANNEL_MAX = 3;

const raster = pages(arg("--slug", "qnss8zkv"), arg("--page", null) ? [arg("--page")] : undefined)
  .slice(0, 1);
const meta = await sharp(raster[0].bytes).metadata();
const { js, probeKb, shippedKb } = await bundle();

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>curl colour probe</title>
<style>
  html, body { margin: 0; background: #000; }
  /* Both in the same box, stacked, so the screenshot clip is identical for each and
     no part of the diff can come from one of them being a pixel to the left. */
  #stage { position: relative; width: max-content; }
  #dom, #gl { position: absolute; inset: 0; display: block; }
</style></head>
<body><div id="stage">
  <img id="dom" src="/page-0.webp" alt="">
  <canvas id="gl"></canvas>
</div><script src="/probe.js"></script></body></html>`;

const { server, origin } = await serve({ html: HTML, js, rasters: raster });
const browser = await launch({
  headless: HEADLESS,
  // A viewport big enough to hold the page at its intrinsic size, at DPR 1. Any other
  // ratio puts the browser's resampler on one side of the comparison and the GPU's on
  // the other, and the answer would be about filtering rather than about colour.
  width: meta.width,
  height: meta.height,
  dpr: 1,
});

const bail = async (message, code = 1) => {
  console.error(`\n  ${message}\n`);
  browser.close();
  server.close();
  process.exit(code);
};

await browser.send("Page.navigate", { url: origin });
const probe = await awaitProbe(browser.evaluate, bail);
const gpu = await browser.gpu();

const clip = { x: 0, y: 0, width: probe.width, height: probe.height, scale: 1 };
async function shoot(which) {
  await browser.evaluate(`window.curlShow(${JSON.stringify(which)})`);
  return browser.shoot(clip);
}
const domPng = await shoot("dom");
const glPng = await shoot("gl");

/* — comparison ————————————————————————————————————————————— */

async function rawPixels(png) {
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

const a = await rawPixels(domPng);
const b = await rawPixels(glPng);
if (a.width !== b.width || a.height !== b.height) {
  await bail(`Different sizes: ${a.width}x${a.height} against ${b.width}x${b.height}`);
}

let loose = 0;
let worst = 0;
let sum = 0;
const histogram = new Map();
const over = Buffer.alloc(a.width * a.height, 0);
for (let i = 0, p = 0; i < a.data.length; i += a.channels, p++) {
  let delta = 0;
  for (let c = 0; c < 3; c++) delta = Math.max(delta, Math.abs(a.data[i + c] - b.data[i + c]));
  sum += delta;
  histogram.set(delta, (histogram.get(delta) ?? 0) + 1);
  if (delta > worst) worst = delta;
  if (delta > CHANNEL_TOLERANCE) {
    loose++;
    over[p] = 255;
  }
}

// The clustered rule from visual.mjs: a differing pixel counts only when at least two
// of its four neighbours differ too. Isolated pixels are dither; connected ones are
// geometry.
const mask = Buffer.alloc(a.width * a.height, 0);
let clustered = 0;
const at = (x, y) =>
  x < 0 || y < 0 || x >= a.width || y >= a.height ? 0 : over[y * a.width + x] > 0 ? 1 : 0;
for (let y = 0; y < a.height; y++) {
  for (let x = 0; x < a.width; x++) {
    if (!over[y * a.width + x]) continue;
    if (at(x - 1, y) + at(x + 1, y) + at(x, y - 1) + at(x, y + 1) >= 2) {
      mask[y * a.width + x] = 255;
      clustered++;
    }
  }
}

const total = a.width * a.height;
const share = clustered / total;

const failures = [];
if (share > PIXEL_BUDGET) {
  failures.push(
    `${(share * 100).toFixed(4)}% of pixels differ in a cluster, budget ${(PIXEL_BUDGET * 100).toFixed(4)}%`,
  );
}
if (worst > WORST_CHANNEL_MAX) {
  failures.push(
    `worst channel difference is ${worst}, ceiling ${WORST_CHANNEL_MAX} — the transfer function is wrong, not just quantised`,
  );
}

if (WRITE || failures.length > 0) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "dom.png"), domPng);
  writeFileSync(join(OUT, "gl.png"), glPng);
  await sharp(mask, { raw: { width: a.width, height: a.height, channels: 1 } })
    .png()
    .toFile(join(OUT, "diff.png"));
}

const bands = [...histogram.entries()].sort((x, y) => x[0] - y[0]).slice(0, 6);

console.log(`
  page        ${raster[0].name}  ${a.width}x${a.height}
  gpu         ${gpu}${HEADLESS ? "  (headless, angle)" : ""}
  curl bundle ${shippedKb.toFixed(1)}KB minified, unminified probe ${probeKb.toFixed(1)}KB

  worst channel delta   ${worst}  (ceiling ${WORST_CHANNEL_MAX})
  mean channel delta    ${(sum / total).toFixed(4)}
  over tolerance (${CHANNEL_TOLERANCE})    ${loose} px  ${((loose / total) * 100).toFixed(4)}%
  clustered             ${clustered} px  ${(share * 100).toFixed(4)}%
  delta distribution    ${bands.map(([d, n]) => `${d}:${((n / total) * 100).toFixed(2)}%`).join("  ")}
`);

browser.close();
server.close();

if (failures.length > 0) {
  console.error(
    `  FAIL  ${failures.join("\n        ")}\n\n` +
      `        Shots written to ${OUT}/. The texture pipeline is upstream of everything the\n` +
      `        renderer does, so nothing else can be judged until this is clean.\n`,
  );
  process.exit(1);
}

console.log(
  `  PASS  a page survives the texture pipeline unchanged.` +
    (worst > 0
      ? `\n        Worst channel is ${worst}: 8-bit quantisation of the sRGB round trip, nothing more.\n`
      : `\n        Bit-identical.\n`),
);
