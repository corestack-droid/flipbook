/**
 * Does a minified page match what a good resampler would have produced?
 *
 * This is the gate the first attempt at mipmaps failed, and the reason that attempt was backed out
 * rather than shipped. It is worth being precise about why it is the right instrument, because the
 * defect it measures — text and hairline rules crawling as a page moves — is the kind that invites
 * being judged by eye, and the eye is unreliable on it: aliasing looks like sharpness in a still.
 *
 * The measurement. A page is drawn flat and at rest, at a chosen minification, and compared against
 * the *same source raster resampled offline to the same size with lanczos*. At `p = 0` those two
 * should be the same picture — there is no deformation, no lighting, nothing between the texture
 * and the framebuffer but the sampler. So the difference is the sampler's error, and RMS over the
 * whole page is a fair summary of it: undersampling shows up as scattered large deviations where a
 * tap landed on the wrong side of a stroke, which is exactly what RMS is sensitive to.
 *
 * Ground truth in **linear light**: a reference that averaged sRGB-encoded bytes would score an
 * encoded-byte chain as correct and a linear one as an error, which is the whole question this was
 * built to adjudicate. `--srgb-truth` runs it the other way for anyone who wants the difference.
 *
 * **What this cannot answer, and it took building it to see why.** The table below says a mip chain
 * scores worse than no chain at every minification. That is not evidence against mipmaps: trilinear
 * is blurrier than a correctly sized resample, and RMS against a sharp reference punishes uniform
 * blur harder than it punishes the sparse errors of undersampling. The defect mipmaps address is
 * *temporal* — texels crawling as the sheet moves — and every frame scored here is still. So these
 * numbers gate arithmetic, not the decision. `npm run curl:motion` is the one that can.
 *
 *   npm run curl:alias                 # real GPU, in a window
 *   npm run curl:alias -- --headless    # ANGLE
 *   npm run curl:alias -- --write       # keep the PNGs in .perf/curl-alias/
 *
 * What it does not measure: anything under a curl. A deformed page has no offline reference to
 * compare against — the correct image depends on the deformation, which is the thing being tested.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { arg, awaitProbe, bundle, has, launch, pages, serve } from "./curl-harness.mjs";

const HEADLESS = has("--headless");
const WRITE = has("--write");
const SRGB_TRUTH = has("--srgb-truth");
const OUT = ".perf/curl-alias";

/**
 * The minifications to measure, and why these three.
 *
 * 2.00x is the case that matters: a fitted book on a laptop puts a 1600px page on about 636 device
 * pixels, which is 2.52x, and 2.00x is the nearest round number in the range readers actually get.
 * 1.25x is mild minification, where a mip chain starts to be consulted at all and a chain that is
 * merely blurry will show it. 0.71x is *magnification* — level 0 is all that should ever be
 * sampled, so a change that moves this number has broken something it should not be touching.
 */
const MINIFICATIONS = [0.71, 1.25, 2.0, 2.52, 3.2];

/**
 * The two filter states left.
 *
 * A third ran a hand-built linear-light chain, which is how the driver's arithmetic came to be
 * checked at all: the hand-built chain lost to it, which made no sense until `curl:mipcheck`
 * showed the driver was already averaging in linear light. The chain went; the column went with
 * it. `patches/linear-mip-chain.patch` has it if a driver ever fails that check.
 */
const VARIANTS = [
  { id: 0, label: "no mips" },
  { id: 2, label: "driver mips" },
];

/**
 * The one row that is a pass/fail, and why it is the only one.
 *
 * At 0.71x the page is *magnified*, so level 0 is the only level any sample should ever touch and
 * a chain must change nothing at all. If it does, level selection is wrong — a real bug, and one
 * with a right answer that does not depend on anyone's taste in sharpness.
 *
 * The minified rows have no such answer. They are a record, printed and not judged: mipmaps trade
 * sharpness for stability, this instrument can only see the sharpness half, and gating on half a
 * trade is how the first investigation talked itself into a cause that was not there.
 */
const MAGNIFIED_TOLERANCE = 0.01;

const raster = pages(arg("--slug", "qnss8zkv"), arg("--page", null) ? [arg("--page")] : undefined)
  .slice(0, 1);
const meta = await sharp(raster[0].bytes).metadata();
const { js } = await bundle();

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>curl alias probe</title>
<style>
  html, body { margin: 0; background: #000; }
  #stage { position: relative; width: max-content; }
  #dom, #gl { display: block; }
</style></head>
<body><div id="stage">
  <img id="dom" src="/page-0.webp" alt="">
  <canvas id="gl"></canvas>
</div><script src="/probe.js"></script></body></html>`;

const { server, origin } = await serve({ html: HTML, js, rasters: raster });

const bail = async (message, browser, code = 1) => {
  console.error(`\n  ${message}\n`);
  browser?.close();
  server.close();
  process.exit(code);
};

/** Raw RGB bytes, alpha dropped — the page is opaque and it is not part of the question. */
async function rgb(png) {
  const { data, info } = await sharp(png)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/**
 * The reference: the source raster resampled to the drawn size, in linear light.
 *
 * `pipelineColourspace("scrgb")` is what makes it linear — libvips decodes to linear float, runs
 * the lanczos3 kernel there, and `toColourspace("srgb")` re-encodes at the end. Without it libvips
 * filters the encoded bytes, which is the same arithmetic error this whole exercise is about.
 */
async function truth(width, height) {
  const pipeline = sharp(raster[0].bytes);
  return (SRGB_TRUTH ? pipeline : pipeline.pipelineColourspace("scrgb"))
    .resize(width, height, { kernel: "lanczos3", fit: "fill" })
    .toColourspace("srgb")
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
    .then(({ data, info }) => ({ data, width: info.width, height: info.height }));
}

/**
 * RMS difference over everything but a two-pixel frame.
 *
 * The border is dropped because the two pictures disagree there for a reason that is not filtering:
 * `CLAMP_TO_EDGE` extends the edge texel outward while lanczos runs its kernel off the edge of the
 * image and renormalises. That is a handful of pixels behaving differently by design, and at 0.71x
 * they are a large enough share of a small page to move the third decimal place.
 */
function rms(a, b) {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`size mismatch: ${a.width}x${a.height} against ${b.width}x${b.height}`);
  }
  const margin = 2;
  let sum = 0;
  let n = 0;
  let worst = 0;
  for (let y = margin; y < a.height - margin; y++) {
    for (let x = margin; x < a.width - margin; x++) {
      const i = (y * a.width + x) * 3;
      for (let c = 0; c < 3; c++) {
        const d = a.data[i + c] - b.data[i + c];
        sum += d * d;
        n++;
        if (Math.abs(d) > worst) worst = Math.abs(d);
      }
    }
  }
  return { rms: Math.sqrt(sum / n), worst };
}

/* — measure ————————————————————————————————————————————————— */

const results = [];
let gpu = "unknown";

for (const minify of MINIFICATIONS) {
  const width = Math.max(1, Math.round(meta.width / minify));
  const height = Math.max(1, Math.round(meta.height / minify));
  const reference = await truth(width, height);

  for (const variant of VARIANTS) {
    /*
     * A fresh browser per measurement, rather than one navigated repeatedly.
     *
     * The texture, its levels and its filter parameters all live in a GL context, and this is a
     * comparison *between* two filter states, and a context that still carries the previous run's
     * levels would measure the wrong one of them.
     */
    const browser = await launch({ headless: HEADLESS, width, height, dpr: 1 });
    await browser.send("Page.navigate", {
      url: `${origin}/?mode=alias&minify=${minify}&mips=${variant.id}`,
    });
    const probe = await awaitProbe(browser.evaluate, (m) => bail(m, browser));
    if (gpu === "unknown") gpu = await browser.gpu();

    const png = await browser.shoot({ x: 0, y: 0, width, height, scale: 1 });
    const shot = await rgb(png);
    const score = rms(shot, reference);
    results.push({ minify, mips: variant.id, width, height, ...score, levels: probe.state.mips });

    if (WRITE) {
      mkdirSync(OUT, { recursive: true });
      writeFileSync(join(OUT, `${minify}x-mips${variant.id}.png`), png);
      await sharp(reference.data, {
        raw: { width: reference.width, height: reference.height, channels: 3 },
      })
        .png()
        .toFile(join(OUT, `${minify}x-lanczos.png`));
    }
    browser.close();
  }
}

server.close();

/* — report —————————————————————————————————————————————————— */

const find = (minify, mips) => results.find((r) => r.minify === minify && r.mips === mips);

console.log(`
  page        ${raster[0].name}  ${meta.width}x${meta.height}
  gpu         ${gpu}${HEADLESS ? "  (headless, angle)" : ""}
  reference   lanczos3 in ${SRGB_TRUTH ? "sRGB (--srgb-truth)" : "linear light"}

  RMS error against the reference, in code values, lower is better:

  minification   drawn         no mips   driver mips   difference
`);

const failures = [];
for (const minify of MINIFICATIONS) {
  const off = find(minify, 0);
  const driver = find(minify, 2);
  const delta = driver.rms - off.rms;
  console.log(
    `  ${minify.toFixed(2)}x` +
      `          ${`${off.width}x${off.height}`.padEnd(13)}` +
      ` ${off.rms.toFixed(3).padStart(6)}` +
      `       ${driver.rms.toFixed(3).padStart(6)}` +
      `        ${delta < 0 ? "−" : "+"}${Math.abs(delta).toFixed(3)}` +
      `${minify < 1 ? "   ← gated: a chain must not touch a magnified page" : ""}`,
  );
  if (minify < 1 && Math.abs(delta) > MAGNIFIED_TOLERANCE) {
    failures.push(
      `${minify.toFixed(2)}x is magnified, and the chain moved it by ${delta.toFixed(3)} RMS`,
    );
  }
}

console.log(`
  worst single channel   ${MINIFICATIONS.map((m) => `${m}x: ${find(m, 0).worst}→${find(m, 2).worst}`).join("   ")}

  The minified rows are a record, not a verdict. A chain scoring worse here is trilinear being
  blurrier than a correctly sized resample, which is the price it pays for stability — and
  stability is not in this table. Take the argument to \`npm run curl:motion\`.
`);

if (failures.length > 0) {
  console.error(
    `  FAIL  ${failures.join("\n        ")}\n\n` +
      `        Under magnification every sample should come from level 0, so a mip chain is\n` +
      `        supposed to be invisible. That it is not means level selection is wrong — check\n` +
      `        the derivatives the mesh hands the sampler before touching the chain itself.\n`,
  );
  process.exit(1);
}

console.log(`  PASS  a chain leaves a magnified page alone, which is the part with a right answer.\n`);
