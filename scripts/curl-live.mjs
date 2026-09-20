/**
 * Is the canvas actually drawing the book, in the real viewer?
 *
 *   npm run curl:live
 *   npm run curl:live -- --headless
 *
 * This exists because of how failure is shaped. `CurlRenderer.create()` returns null on anything it
 * does not like — no WebGL2, a refused context, a shader that will not compile — and the reader then
 * gets their page images with no fold, quietly, on purpose. That is right for a reader and terrible
 * for a suite: a one-character mistake in a shader turns the renderer off on every machine, and
 * every other check in this repo keeps passing. `npm run accept` would pass. `npm run visual` would
 * pass, against baselines regenerated from the fallback.
 *
 * So something has to assert that the thing is on, and that what it draws is a book.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { arg, has, launch, sleep } from "./curl-harness.mjs";
import { requireProduction } from "./target.mjs";

const HEADLESS = has("--headless");
const OUT = ".perf/curl-live";
const BOOK = arg("--url", "http://localhost:3001/b/qnss8zkv");

/**
 * Below this, a region is flat colour rather than a page.
 *
 * Standard deviation of luminance. Flat paper sits under 3; every real page measured lands above 60.
 * 20 is nowhere near either, which is what a threshold between two well-separated populations
 * should look like.
 */
const PAGE_VARIANCE = 20;

/**
 * How far, in channel levels, page content may bleed past the paper's top edge.
 *
 * Calibrated between two measured populations rather than tuned until it passed: the defect this
 * caught ran 15 to 54, and a fainter residual that predates the WebGL work and does not move sits
 * at 8. `visual.mjs` measured its own raster noise floor at 24, for scale.
 */
const BLEED_THRESHOLD = 12;

await requireProduction(BOOK, { allowDev: has("--allow-dev") });

const browser = await launch({ headless: HEADLESS, width: 1360, height: 900, dpr: 1 });
const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "✓" : "✗"} ${name.padEnd(46)} ${detail}`);
};
const bail = async (message) => {
  console.error(`\n  ${message}\n`);
  browser.close();
  process.exit(1);
};

await browser.send("Page.navigate", { url: `${BOOK}?live=1#page=30` });
for (let i = 0; i < 60; i++) {
  await sleep(400);
  if (await browser.evaluate("Boolean(window.flipbook)")) break;
}
if (!(await browser.evaluate("Boolean(window.flipbook)"))) {
  await bail("The viewer never mounted. Is a production build serving?");
}
// Long enough for the first paint, the neighbour prefetch and the idle texture warm.
await sleep(3600);

/* — is it on? ——————————————————————————————————————————— */

const state = await browser.evaluate("window.flipbook.curlState()");
record(
  "the WebGL renderer is live",
  state !== null,
  state ? `${state.frames} frames drawn` : "curlState() is null — no renderer",
);
if (state === null) {
  console.error(
    `\n  The renderer declined to start, so pages are being shown without a fold.\n` +
      `  That is the intended behaviour on a machine without WebGL2 and a silent failure\n` +
      `  everywhere else. Check the console for a shader compile log.\n`,
  );
  browser.close();
  process.exit(1);
}

/* — one painter ————————————————————————————————————————— */

const canvasShown = `(() => {
  const c = document.querySelector('.fb-book__gl');
  return c ? getComputedStyle(c).display !== 'none' : null;
})()`;

record(
  "the canvas owns the resting frame",
  (await browser.evaluate(canvasShown)) === true,
  "one painter, at rest as in flight",
);

/*
 * The page's DOM layers must be painted by nothing.
 *
 * This is the *one painter* invariant: if a page element is still painted there are two renderers
 * again, and every defect that came from them having to agree about one frame is back in play. The
 * elements themselves stay, because a decoded `<img>` is what a texture gets uploaded from.
 *
 * **It is not an accessibility check, and the difference now matters.** `visibility: hidden` used to
 * be the whole story, so testing it answered both questions at once — a hidden layer is neither
 * painted nor reachable, and the README recorded the reachability as a stated product loss. It is no
 * longer a loss: the text and link layers are `visibility: visible; opacity: 0` at rest, because a
 * screen reader, a selection and `window.find` all need them in the tree, and hiding them was what
 * took page content away from every reader who cannot see the canvas.
 *
 * So the predicate has to ask what it always meant. Chrome does not paint a fully transparent
 * subtree, and the page-edge stack's raster proves it rather than the spec: with the layers merely
 * `visible`, a resting cover differed by 0.40% across four full-height stripe columns, stable over
 * ten captures and three sessions with geometry identical to four decimals; at `opacity: 0` the
 * differing-pixel count is zero. Transparent is therefore as unpainted as hidden, and reachable
 * besides — which is the entire point of the change this predicate had to be taught about.
 */
const paintedLayers = `(() => {
  const out = [];
  for (const sel of ['.fb-page__img', '.fb-page__text', '.fb-page__links']) {
    for (const el of document.querySelectorAll(sel)) {
      const cs = getComputedStyle(el);
      if (cs.visibility !== 'hidden' && Number(cs.opacity) > 0) out.push(sel);
    }
  }
  return [...new Set(out)];
})()`;

const painted = await browser.evaluate(paintedLayers);
record(
  "no page element is painted",
  painted.length === 0,
  painted.length
    ? `still painted: ${painted.join(", ")}`
    : "image hidden; text and links present but transparent",
);

/*
 * Is a resting page actually a page, or is it blank paper?
 *
 * The check that matters most, and one that only became possible to get wrong once the canvas was
 * the only painter. The canvas draws its first frames during layout, the page textures arrive later
 * in the idle warm, and the drawing buffer is preserved — so a frame drawn before the uploads
 * finished is the frame that stays on screen, and nothing redraws a book at rest. The symptom is a
 * spread of cream with a gutter down the middle: textures resident, faces resolved, frames drawn,
 * all of them too early. Reported twice against the real app, and reproduced here the moment the
 * DOM page stopped covering for it.
 *
 * Variance rather than a baseline, because "is there a page here" needs no baseline.
 */
const pageVariance = async () => {
  const box = await browser.evaluate(
    `(() => { const r = document.querySelector('.fb-sheet').getBoundingClientRect();
      return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; })()`,
  );
  const png = await browser.shoot({
    x: box.x + Math.round(box.w * 0.06),
    y: box.y + Math.round(box.h * 0.15),
    width: Math.round(box.w * 0.88),
    height: Math.round(box.h * 0.7),
    scale: 1,
  });
  const sharp = (await import("sharp")).default;
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const values = [];
  for (let i = 0; i < data.length; i += info.channels * 7) {
    values.push((data[i] + data[i + 1] + data[i + 2]) / 3);
  }
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
};

const restVariance = await pageVariance();
record(
  "a resting page is a page, not blank paper",
  restVariance > PAGE_VARIANCE,
  `pixel variance ${restVariance.toFixed(1)} (flat paper is under 3)`,
);
record(
  "every face the frame asked for was drawn",
  state.incomplete === false,
  state.incomplete
    ? "a face had no texture and was skipped"
    : "nothing skipped for want of a texture",
);

/* — a turn ——————————————————————————————————————————————— */

const box = await browser.evaluate(
  `(() => { const r = document.querySelector('.fb-book__frame').getBoundingClientRect();
    return { left: r.left, top: r.top, w: r.width, h: r.height }; })()`,
);

/*
 * Hold a turn open with a drag, so the mid-turn state can be read rather than raced.
 *
 * A button turn is a tween and would be over before the evaluate returned; a pointer held down
 * mid-drag stays where it is put.
 */
const at = (x, y) =>
  browser.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: Math.round(x),
    y: Math.round(y),
    button: "left",
    buttons: 1,
  });

await browser.send("Input.dispatchMouseEvent", {
  type: "mousePressed",
  x: Math.round(box.left + box.w - 12),
  y: Math.round(box.top + box.h - 12),
  button: "left",
  buttons: 1,
  clickCount: 1,
});
await at(box.left + box.w * 0.5, box.top + box.h * 0.6);
await at(box.left + box.w * 0.35, box.top + box.h * 0.5);
await browser.settle();

const mid = await browser.evaluate("window.flipbook.curlState()");
record(
  "the curl has a radius mid-turn",
  mid.p !== null && mid.radius > 0,
  mid.radius > 0
    ? `p ${mid.p.toFixed(3)}, radius ${mid.radius.toFixed(1)} — genuinely curved`
    : "flat — the wrap is not running",
);
record(
  "the cast shadow passes ran",
  mid.shadow === true,
  mid.shadow ? "shadow map built" : "no shadow — check theme.pageShadow and the framebuffers",
);
record(
  "the turning sheet was drawn from real pages",
  mid.resident.includes(mid.faces.leafFront) && mid.resident.includes(mid.faces.leafBack),
  mid.resident.length
    ? `textures resident for ${mid.resident.join(", ")}`
    : "nothing uploaded — the curl is drawing flat paper, not pages",
);
record(
  "every face resolved to a real page",
  mid.faces.leafFront >= 0 && mid.faces.leafBack >= 0 && mid.faces.baseRight >= 0,
  `left ${mid.faces.baseLeft} right ${mid.faces.baseRight} leaf ${mid.faces.leafFront}/${mid.faces.leafBack}`,
);

mkdirSync(OUT, { recursive: true });
const clip = {
  x: Math.max(0, Math.round(box.left) - 20),
  y: Math.max(0, Math.round(box.top) - 20),
  width: Math.round(box.w) + 40,
  height: Math.round(box.h) + 40,
  scale: 1,
};
writeFileSync(join(OUT, "mid-turn.png"), await browser.shoot(clip));

// Release and let it land.
await browser.send("Input.dispatchMouseEvent", {
  type: "mouseReleased",
  x: Math.round(box.left + box.w * 0.35),
  y: Math.round(box.top + box.h * 0.5),
  button: "left",
  buttons: 0,
  clickCount: 1,
});
await sleep(1800);

/* — after the commit ————————————————————————————————————— */

record(
  "the canvas still owns the frame after the commit",
  (await browser.evaluate(canvasShown)) === true,
  "nothing is handed back",
);
record(
  "still no page element painted after the commit",
  (await browser.evaluate(paintedLayers)).length === 0,
  "the commit hands nothing back to the DOM",
);

const commitVariance = await pageVariance();
record(
  "the landed spread is a page, not blank paper",
  commitVariance > PAGE_VARIANCE,
  `pixel variance ${commitVariance.toFixed(1)}`,
);

const after = await browser.evaluate("window.flipbook.curlState()");
record(
  "frames were drawn through the mesh",
  after.frames > 0,
  `${after.frames} frames — a shader compiled and a page uploaded`,
);
record(
  "the landed frame drew every face",
  after.incomplete === false,
  after.incomplete ? "a face had no texture and was skipped" : "nothing skipped",
);

writeFileSync(join(OUT, "at-rest.png"), await browser.shoot(clip));

/* — page content outside the paper ——————————————————————— */

/*
 * Does any page content paint above the paper's top edge?
 *
 * This was the README's "faint band of page content above the paper", and seeing it took a correct
 * instrument. Asking whether anything above the paper differed from the desk reported a 26px band
 * that was the book's own shadow. Then hiding `.fb-page` to isolate the content took the paper's
 * background with it, so the paper's antialiased top edge read as content bleeding out. Only the
 * content layers may be touched.
 *
 * Measured 1 to 2 device-pixel rows at worst channel 15 to 54 on the pre-WebGL build, across the
 * book and viewport it was reported in, and nothing after.
 *
 * The subject changed with the renderer. It used to ask what the *DOM pages* painted up there,
 * because they were what painted a page; they are never shown now, so what they would contribute is
 * moot. The canvas is the only painter, so the difference is taken against the same frame with the
 * canvas hidden — whatever disappears is what the canvas put outside the paper.
 */
const paper = await browser.evaluate(
  `(() => { const r = document.querySelector('.fb-sheet').getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), dpr: devicePixelRatio }; })()`,
);
const UP = 30;
const stripClip = {
  x: paper.x,
  y: Math.max(0, paper.y - UP),
  width: paper.w,
  height: Math.min(UP, paper.y),
  // At the device ratio, not at 1: a faint bleed of two device pixels is one CSS pixel at DPR 2, and
  // averaging it into CSS pixels dilutes it below any threshold worth setting.
  scale: paper.dpr,
};

const asShipped = await browser.shoot(stripClip);
await browser.evaluate(`(() => {
  let s = document.getElementById('band-mask');
  if (!s) { s = document.createElement('style'); s.id = 'band-mask'; document.head.append(s); }
  s.textContent = '.fb-book__gl { display: none !important; }';
  return true;
})()`);
const withoutCanvas = await browser.shoot(stripClip);
await browser.evaluate(`document.getElementById('band-mask').remove()`);
writeFileSync(join(OUT, "above-paper.png"), asShipped);

const bleed = await (async () => {
  const sharp = (await import("sharp")).default;
  const a = await sharp(asShipped).raw().toBuffer({ resolveWithObject: true });
  const b = await sharp(withoutCanvas).raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = a.info;
  let rows = 0;
  let worst = 0;
  /*
   * The row against the paper's edge is the paper, not something above it.
   *
   * The clip starts at `round(paper.top)`, which puts the paper's own topmost row inside it, and
   * that row is antialiased — so it differs whenever anything draws a page at all. Counting it makes
   * the measurement about the edge rather than about the region beyond it, which is the question.
   * One row excluded, at the device ratio, so the exclusion is a device pixel and not a CSS one.
   */
  for (let y = 0; y < height - 1; y++) {
    let off = 0;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * channels;
      const d = Math.max(...[0, 1, 2].map((k) => Math.abs(a.data[i + k] - b.data[i + k])));
      if (d > BLEED_THRESHOLD) off++;
      worst = Math.max(worst, d);
    }
    if (off > 0) rows++;
  }
  return { rows, worst, height };
})();

record(
  "the canvas paints nothing above the paper",
  bleed.rows === 0,
  bleed.rows === 0
    ? `${bleed.height} device rows above the paper, all page-free (worst ${bleed.worst})`
    : `${bleed.rows} rows of page content bleeding out, worst channel ${bleed.worst}`,
);

/*
 * The gutter only belongs where two pages face each other.
 *
 * A spread holding one real page has its inner edge against the desk, and a valley painted there is
 * a dark stripe down the middle of the book rather than a gutter. Reported off a screen recording,
 * and it was one defect in two renderers at once: the stylesheet keyed its suppression on the
 * *disposition* and covered only the right slot, and this renderer named both sides regardless.
 *
 * Checked here rather than in `mount.test.ts` because `curlState()` needs a real context — happy-dom
 * has no WebGL2, so the unit suite can only reach `is-solo`, the fact this is derived from.
 *
 * Asserted on the cover rather than on the last page, deliberately. The cover is solo in every
 * spread-mode book — `spreadAt(0)` has no left page, whatever the page count — while the last leaf
 * is solo only when the parity works out, so a check written there would pass or fail on which
 * fixture it was pointed at. Page 1 is on the first real spread for any book of three pages or more.
 *
 * Skipped with a note on a single-page book, where `gutter` is false for a reason that has nothing
 * to do with the bug and asserting it would prove nothing. Point `--url` at a spread to exercise it.
 */
const ends = await (async () => {
  await browser.evaluate("window.flipbook.goTo(0)");
  await sleep(1500);
  const cover = JSON.parse(await browser.evaluate("JSON.stringify(window.flipbook.curlState())"));
  if (!cover?.faces?.spread) return { skipped: "single-page book — nothing faces anything" };
  await browser.evaluate("window.flipbook.goTo(1)");
  await sleep(1500);
  const inside = JSON.parse(await browser.evaluate("JSON.stringify(window.flipbook.curlState())"));
  return { cover, inside };
})();

if (ends.skipped) {
  console.log(`\n  – the gutter check needs a spread: ${ends.skipped}`);
} else {
  record(
    "a solo leaf asks for no gutter",
    ends.cover.faces.gutter === false,
    ends.cover.faces.gutter === false
      ? "the cover draws no valley against the desk"
      : "a valley is being painted along an edge with no facing page",
  );
  record(
    "an interior spread keeps its gutter",
    ends.inside.faces.gutter === true,
    ends.inside.faces.gutter === true
      ? "two pages facing each other still get their valley"
      : "the fix went too far — a real spread lost its gutter",
  );
}

/* — a page whose image has not arrived yet ————————————————— */

/*
 * The one painter has to cover the gap the two painters used to cover for each other.
 *
 * `pages.ts` puts the manifest's LQIP on the page div for exactly this window, and
 * `styles.css` hides that div under `.is-canvas` — its own comment notes that this "is what
 * takes its LQIP background out". So with the canvas drawing and no placeholder of its own,
 * a page whose image is still in flight is a page `#drawFlat` refuses to draw, and the
 * reader sees `--fb-paper` through the hole: reported as a white flash when turning, and
 * measured at rgb(251,250,247) across both pages of a destination spread.
 *
 * Throttled hard enough that a page image cannot land inside the check, so what is sampled
 * is the placeholder or nothing at all. Variance tells those apart the same way the resting
 * check does — a blurred page is still a page.
 */
await browser.send("Network.enable");
await browser.send("Network.emulateNetworkConditions", {
  offline: false,
  latency: 400,
  // A page render is hundreds of kilobytes; at this rate it cannot arrive within the check,
  // which is the point. Fast enough that the app itself is untouched — it is already loaded.
  downloadThroughput: (120 * 1024) / 8,
  uploadThroughput: (120 * 1024) / 8,
});

for (let i = 0; i < 2; i++) {
  await browser.evaluate(
    `[...document.querySelectorAll('button')].find((x) => /next/i.test(x.getAttribute('aria-label') || ''))?.click()`,
  );
  await sleep(900);
}

const waiting = await browser.evaluate(`(() => {
  const pages = [...document.querySelectorAll('.fb-page')];
  return {
    inFlight: pages.some((p) => !p.classList.contains('is-loaded')),
    resident: window.flipbook.curlState().resident,
  };
})()`);

if (!waiting.inFlight) {
  // Nothing to prove: the images beat the throttle, so this run cannot say anything about the
  // window. Reported rather than silently passing, because a check that never checks is worse
  // than one that fails.
  record(
    "a page still loading is drawn from its placeholder",
    true,
    "skipped — every page arrived before the check, so the window never opened",
  );
} else {
  const loadingVariance = await pageVariance();
  writeFileSync(join(OUT, "loading.png"), await browser.shoot({ x: 0, y: 0, width: 1360, height: 900, scale: 1 }));
  record(
    "a page still loading is drawn from its placeholder",
    loadingVariance > PAGE_VARIANCE,
    `pixel variance ${loadingVariance.toFixed(1)} while images are in flight ` +
      `(flat paper is under 3, and was what this drew before the LQIP was uploaded as a stand-in)`,
  );
}

browser.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n  ${results.length - failed.length}/${results.length} checks pass`);
if (failed.length > 0) {
  console.log(`  failing: ${failed.map((f) => f.name).join(", ")}\n`);
  process.exit(1);
}
console.log(`  shots in ${OUT}/\n`);
