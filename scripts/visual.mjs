/**
 * Visual regression for the fold, at exact progress.
 *
 *   npm run visual -- --headless             # compare (the mode to trust)
 *   npm run visual -- --headless --update    # write baselines for that mode
 *   npm run visual                           # windowed, its own baseline set
 *
 * **Baselines are per rendering mode**, in `baselines/headless/` and `baselines/windowed/`, and the
 * two are not interchangeable — see `MODE`. Prefer headless for anything whose answer matters: it is
 * bit-identical run to run, where a windowed run can be disturbed by the real cursor sitting on a
 * corner and by any other Chrome competing for the GPU.
 *
 * The sensitivity is not assumed. A 3% error in the curl radius — under half the 8% `curl:mirror`
 * calibrates with — fails all six fold shots at 0.73% to 1.78% against a 0.06% budget, 12x to 30x
 * over, while the four settled shots correctly still pass because the radius is zero at rest.
 *
 * Why exact progress rather than screenshots during a tween: a tween sampled at a wall-clock
 * moment lands at a different progress on every machine and every run, so its pixels cannot
 * be diffed — the shot would differ because the page had travelled further, not because the
 * fold changed. Holding the fold at a measured progress makes the geometry the only variable,
 * which is what turns "the fold looks wrong" into a test.
 *
 * That is a real trade: these snapshots test the fold's shape at a given progress, not what a
 * turn looks like at 200ms. So a real tween runs at the end and asserts its frame count and
 * worst frame, which keeps the timing coverage that exact-progress shots deliberately give up.
 *
 * Progress is not requested, it is achieved and then verified. Asking for a pointer position
 * is not the same as getting the fold it implies: `bind` pulls a pointer back to the furthest
 * fold that does not tear the sheet off its spine, so an aimed 0.93 came out as 0.889 the
 * first time this was tried. The harness aims, reads the progress back off the reflection the
 * renderer wrote, corrects, and refuses to snapshot anything it could not land within
 * tolerance — a baseline captured at a different geometry than its name claims is worse than
 * no baseline.
 *
 * The synthetic fixture is the subject on purpose. Flat colour and a page number compress to
 * a few KB, so baselines can live in git; the artwork is deterministic; and a straight crease
 * across a flat field makes a geometry regression obvious rather than lost in a photograph.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { requireProduction } from "./target.mjs";

const CHROME =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const arg = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")
    ? process.argv[i + 1]
    : fallback;
};
const has = (flag) => process.argv.includes(flag);

const ORIGIN = arg("--origin", "http://localhost:3001");
const SLUG = arg("--slug", "qnss8zkv");
const UPDATE = has("--update");
const DIR = arg("--dir", "tests/visual");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A channel difference this small is not a change.
 *
 * Measured, not guessed. Comparing a run against itself with nothing altered produced
 * differences up to 17 on saturated colour and exactly 0 on white — the pages decode to YUV
 * (visible as `decodeToYUV` in a timeline trace) and the conversion back does not round
 * identically on every raster pass. White survives the round trip exactly; a saturated green
 * came back as 153,244,196 one run and 136,255,194 the next.
 *
 * 24 sits above that floor with margin and stays far below what the test is for. A geometry
 * regression moves an edge between paper and background or paper and shadow, and those
 * deltas are in the hundreds: the 116px landing teleport would have shifted a hard edge
 * across a third of a page.
 */
const CHANNEL_TOLERANCE = 24;
/** And this share of pixels may differ by more than that before it counts. */
const PIXEL_BUDGET = 0.0006;
/** How close the achieved fold progress must be to the one asked for. */
const PROGRESS_TOLERANCE = 0.01;

await requireProduction(`${ORIGIN}/b/${SLUG}`, { allowDev: has("--allow-dev") });

/*
 * The shots.
 *
 * Settled spreads cover the three layouts that differ structurally — the cover alone, an
 * interior spread, the last leaf — plus one arrived-at-by-turning-back, because the backward
 * path assembles the spread from the other side and has had its own bugs.
 *
 * Mid-fold covers the shape early, at the halfway crease, and late. Late is where the
 * interesting regression lives: 0.93 is where the turn used to stop and teleport, so a
 * snapshot either side of it would have caught that in one glance.
 *
 * 0.97 is later still, and was added after the set that ended at 0.88 missed a defect
 * whole seconds long to a reader. The page being uncovered is revealed from its outer
 * edge inward, so the strip along the spine — the one carrying the gutter shading — is
 * the last thing to appear, somewhere past 0.9. Anything that changes about a page at
 * the moment it lands is invisible to a snapshot taken before then, and this one was:
 * the gutter arrived at the commit rather than with the page, and every shot up to 0.88
 * matched at 0.0000% while it did.
 */
const SHOTS = [
  { name: "settled-cover", page: 1 },
  { name: "settled-interior", page: 30 },
  { name: "settled-last", page: 60 },
  { name: "settled-after-back", page: 30, back: 1 },
  { name: "fold-forward-p30", page: 30, fold: { p: 0.3, dir: 1 } },
  { name: "fold-forward-p50", page: 30, fold: { p: 0.5, dir: 1 } },
  { name: "fold-forward-p70", page: 30, fold: { p: 0.7, dir: 1 } },
  { name: "fold-forward-p88", page: 30, fold: { p: 0.88, dir: 1 } },
  { name: "fold-forward-p97", page: 30, fold: { p: 0.97, dir: 1 } },
  { name: "fold-back-p50", page: 30, fold: { p: 0.5, dir: -1 } },
];

/* — browser ———————————————————————————————————————————— */

const port = 9450 + Math.floor(Math.random() * 40);
const chrome = spawn(
  CHROME,
  [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=/tmp/visual-${port}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1360,900",
    "--window-position=20,20",
    ...(has("--headless") ? ["--headless=new", "--hide-scrollbars", "--use-gl=angle"] : []),
    "about:blank",
  ],
  { stdio: "ignore" },
);

let target;
for (let i = 0; i < 60; i++) {
  try {
    target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(
      (t) => t.type === "page",
    );
    if (target) break;
  } catch {}
  await sleep(250);
}
if (!target) {
  chrome.kill();
  console.error("  Chrome never opened a debuggable page");
  process.exit(1);
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve) => (ws.onopen = resolve));
let id = 0;
const pending = new Map();
ws.onmessage = ({ data }) => {
  const message = JSON.parse(data);
  if (message.id) {
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  }
};
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const n = ++id;
    pending.set(n, resolve);
    ws.send(JSON.stringify({ id: n, method, params }));
  });
const evaluate = (expression) =>
  send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }).then(
    (r) => r.result?.result?.value,
  );

await send("Page.enable");
// DPR 1 throughout. Baselines at 2 are four times the bytes for no extra geometry, and the
// device-pixel question belongs to the acceptance run, not to a picture diff.
await send("Emulation.setDeviceMetricsOverride", {
  width: 1360,
  height: 860,
  deviceScaleFactor: 1,
  mobile: false,
});

/**
 * Hide everything that moves on its own.
 *
 * The pager carries a page number, the hint fades on a timer, and the perf overlay is a
 * clock. All three sit over the paper and inside the crop, and any of them would make every
 * diff fail for reasons that have nothing to do with the fold.
 */
const MASK = `(() => {
  let style = document.getElementById('visual-mask');
  if (!style) {
    style = document.createElement('style');
    style.id = 'visual-mask';
    document.head.append(style);
  }
  style.textContent = '.fb-pager, .fb-hint, .fb-perf, .fb-thumbs, .fb-toast { display: none !important; }';
  return true;
})()`;

/** Which renderer is drawing, so a run says what produced its pixels. */
const RENDERER = `(() => {
  const state = window.flipbook && window.flipbook.curlState && window.flipbook.curlState();
  if (!state) return 'fold (2D)';
  return 'curl (' + state.mode + (state.shadow ? ', shadow' : '') + ')';
})()`;

const READY = `(() => {
  const paper = document.querySelector('.fb-page.is-loaded');
  const frame = document.querySelector('.fb-book__frame');
  const next = [...document.querySelectorAll('button')].some((b) =>
    /next|prev/i.test(b.getAttribute('aria-label') || ''));
  return Boolean(paper && next && frame && frame.getBoundingClientRect().width > 200);
})()`;

const FRAME = `(() => {
  const r = document.querySelector('.fb-book__frame').getBoundingClientRect();
  return { left: Math.round(r.left), top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
})()`;

/**
 * The fold progress currently on screen, read off the reflection the renderer wrote.
 *
 * `offsetWidth`, not the bounding rect: the book is scaled by a transform, so the rect is in
 * screen pixels while the matrix is in the design space the geometry uses. Mixing them gave a
 * plausible, wrong answer the first time.
 */
/*
 * Progress is asked for with the direction, not sniffed from the DOM.
 *
 * Two readbacks now, because there are two renderers.
 *
 * The 3D curl draws a mesh and writes no matrix, so there is nothing in the DOM to read a
 * progress off — it reports one instead, through `viewer.curlState()`. The flat fold still
 * writes its reflection into a style attribute and still has to be read that way, because it
 * is what a machine with no WebGL2 gets and it is exactly as much the thing under test.
 *
 * Which one answers is not chosen here. `curlState()` returns null whenever the flat path is
 * in charge — no WebGL2, a lost context, a book in a non-fold effect — so asking the curl
 * first and falling through gets it right in every case without this file needing to know
 * which renderer the browser settled on.
 *
 * What must not change is the rule around it: a shot that cannot be landed within
 * PROGRESS_TOLERANCE of its target fails rather than being recorded at whatever geometry it
 * reached. That rule is the reason these baselines mean something, and it is unaffected by
 * where the number comes from.
 *
 * The first version inferred the direction from whether the flap's inline transform contained
 * `translateX(0px)`, which is true for a backward turn and also true for any layout where the
 * flap happens to sit at the origin. The caller already knows which way it is dragging; there
 * is no reason to guess.
 */
const progressExpr = (dir) => `(() => {
  const curl = window.flipbook && window.flipbook.curlState && window.flipbook.curlState();
  if (curl) return curl.p;

  const flap = document.querySelector('.fb-slot--flap');
  if (!flap || !flap.classList.contains('is-folding')) return null;
  const m = getComputedStyle(document.querySelector('.fb-flap__mirror')).transform;
  if (!m || m === 'none') return null;
  const [a, b, c, d, e] = m.replace(/matrix\\(|\\)/g, '').split(',').map(Number);
  const page = document.querySelector('.fb-slot--right');
  const w = page.offsetWidth, h = page.offsetHeight;
  const O = ${dir} > 0 ? { x: w, y: h } : { x: 0, y: h };
  const landed = a * O.x + c * O.y + e;
  return ${dir} > 0 ? (w - landed) / (2 * w) : landed / (2 * w);
})()`;

/*
 * A fresh document per shot, forced with a unique query.
 *
 * Navigating from `#page=30` to `#page=60` on the same URL is a hash change, not a load: the
 * viewer hears `hashchange` and *animates* to the new page. So each shot inherited whatever
 * the previous one left behind, and `settled-last` came back 84.85% different from its
 * baseline — a genuinely different picture, because in one run it had arrived by animating
 * across thirty leaves and in the other by loading there. A distinct query makes every shot
 * an independent page load, which is the only way a baseline means one thing.
 */
let shotCounter = 0;
async function goTo(page) {
  await send("Page.navigate", { url: `${ORIGIN}/b/${SLUG}?shot=${++shotCounter}#page=${page}` });
  await send("Page.bringToFront").catch(() => {});
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    if (await evaluate(READY)) break;
  }
  await evaluate(MASK);
  // Long enough for the first-paint fade and any warming to settle.
  await sleep(2200);
}

/** Aim at a progress, measure what happened, correct. */
async function holdFoldAt(targetP, dir, box) {
  const corner = dir > 0
    ? { x: box.left + box.w - 12, y: box.top + box.h - 12 }
    : { x: box.left + 12, y: box.top + box.h - 12 };
  const aimFor = (p) => Math.round(dir > 0 ? box.left + box.w * (1 - p) : box.left + box.w * p);

  await send("Input.dispatchMouseEvent", {
    type: "mousePressed", x: corner.x, y: corner.y, button: "left", buttons: 1, clickCount: 1,
  });

  let x = aimFor(targetP);
  const y = Math.round(box.top + box.h - 26);
  let achieved = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
    await sleep(90);
    achieved = await evaluate(progressExpr(dir));
    if (achieved === null) continue;
    const error = targetP - achieved;
    if (Math.abs(error) <= PROGRESS_TOLERANCE) break;
    // The mapping is close to linear in x, so a proportional correction converges quickly.
    x -= Math.round(dir * error * box.w);
    x = Math.min(Math.max(x, box.left - box.w), box.left + box.w * 2);
  }
  await sleep(220);
  return { achieved: await evaluate(progressExpr(dir)) };
}

async function releaseDrag(box) {
  await send("Input.dispatchMouseEvent", {
    type: "mouseReleased", x: box.left + Math.round(box.w / 2), y: box.top + box.h - 26,
    button: "left", buttons: 0,
  });
  await sleep(1600);
}

async function shoot(box) {
  const { result } = await send("Page.captureScreenshot", {
    format: "png",
    clip: { x: box.left, y: box.top, width: box.w, height: box.h, scale: 1 },
  });
  return Buffer.from(result.data, "base64");
}

/**
 * Shoot until the picture stops changing.
 *
 * A fixed settle time is a guess, and the guess was wrong for the last page: arriving there
 * makes the book a solo leaf, which re-centres it, and a capture taken while that was still
 * interpolating differed from the baseline by a sub-pixel shift of everything — 0.33% of
 * pixels sprinkled across a full-width band, which reads like a rendering change and is not
 * one. Waiting for two identical frames proves quiescence instead of assuming it.
 *
 * Byte equality is the right test here: PNG encoding is deterministic for identical pixels,
 * so two equal buffers mean nothing moved at all.
 */
async function shootStable(box, { tries = 10, gap = 220 } = {}) {
  let previous = await shoot(box);
  for (let i = 0; i < tries; i++) {
    await sleep(gap);
    const next = await shoot(box);
    if (next.equals(previous)) return { png: next, settled: true, waited: (i + 1) * gap };
    previous = next;
  }
  return { png: previous, settled: false, waited: tries * gap };
}

/* — comparison ————————————————————————————————————————— */

async function raw(png) {
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

async function compare(baselinePng, actualPng) {
  const a = await raw(baselinePng);
  const b = await raw(actualPng);
  if (a.width !== b.width || a.height !== b.height) {
    return { sizeChanged: `${a.width}x${a.height} → ${b.width}x${b.height}` };
  }
  let loose = 0;
  let worst = 0;
  // Not `raw`: that is the decoder called two lines above, and shadowing it here put the
  // call in a temporal dead zone — a ReferenceError on every run, found by reading.
  const overTolerance = Buffer.alloc(a.width * a.height, 0);
  for (let i = 0, p = 0; i < a.data.length; i += a.channels, p++) {
    let delta = 0;
    for (let c = 0; c < 3; c++) delta = Math.max(delta, Math.abs(a.data[i + c] - b.data[i + c]));
    if (delta > worst) worst = delta;
    if (delta > CHANNEL_TOLERANCE) {
      loose++;
      overTolerance[p] = 255;
    }
  }

  /*
   * Isolated pixels are noise; connected ones are geometry.
   *
   * Repeating the same comparison against unchanged code produced 0.00% on one run and
   * 0.26% on the next, with the *same* pixels flipping — soft radial gradients and a
   * blurred desk shadow, whose dither pattern is not stable across raster passes. Raising
   * the channel tolerance past that would have worked and would also have blinded the test
   * to any real change smaller than the dither, which is most of them.
   *
   * A geometry regression moves an edge, and an edge is connected: the crease, the flap
   * boundary, the page stack. Dither is salt and pepper. So a differing pixel counts only
   * when at least two of its four neighbours differ too, which leaves edges intact and
   * discards speckle. The raw count is still reported, so the noise floor stays visible
   * rather than being quietly swallowed.
   */
  const mask = Buffer.alloc(a.width * a.height, 0);
  let differing = 0;
  const at = (x, y) =>
    x < 0 || y < 0 || x >= a.width || y >= a.height ? 0 : overTolerance[y * a.width + x] > 0 ? 1 : 0;
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      if (!overTolerance[y * a.width + x]) continue;
      const neighbours = at(x - 1, y) + at(x + 1, y) + at(x, y - 1) + at(x, y + 1);
      if (neighbours >= 2) {
        mask[y * a.width + x] = 255;
        differing++;
      }
    }
  }

  const share = differing / (a.width * a.height);
  return {
    differing,
    share,
    looseShare: loose / (a.width * a.height),
    worst,
    width: a.width,
    height: a.height,
    mask,
  };
}

/* — run ———————————————————————————————————————————————— */

/*
 * Baselines are kept per rendering mode, and comparing across modes is the bug this fixes.
 *
 * A windowed Chrome draws through the real GPU; `--headless` draws through ANGLE. They do not
 * produce the same pixels, and nothing here used to say so — one set of baselines served both, so
 * whichever mode had not written them failed by a fixed amount that looked exactly like a
 * regression. Measured on `0de1bcc` with no changes at all: seven of ten shots failing headless
 * against a windowed set, `fold-back-p50` by 14.38%.
 *
 * That is also why this harness had a reputation for flakiness it did not deserve. Within one mode
 * it is *bit-identical* run to run — two consecutive headless runs agree to four decimal places on
 * all ten shots. What it could not survive was being run in the other mode, or alongside orphaned
 * Chrome instances competing for the GPU, which produced 18-61% readings and one frame with no fold
 * drawn at all. The mode is now part of the path, so the first of those cannot happen silently; the
 * second is why `--headless` is the mode to trust for a comparison.
 */
const MODE = has("--headless") ? "headless" : "windowed";
const baselines = join(DIR, "baselines", MODE);
const output = join(DIR, "actual");
mkdirSync(baselines, { recursive: true });
if (!UPDATE) mkdirSync(output, { recursive: true });

console.log(
  `\n  ${ORIGIN}/b/${SLUG}  ·  ${MODE}  ·  ${UPDATE ? "writing baselines" : "comparing"}\n`,
);
/*
 * A missing set for this mode is said out loud rather than reported as ten failures.
 *
 * The first version of this compared against whatever was on disk, so running in the other mode
 * produced a full sheet of red that read as a broken renderer. "No baselines for this mode" is a
 * different sentence from "the fold changed", and only one of them is ever true here.
 */
if (!UPDATE && !existsSync(join(baselines, `${SHOTS[0].name}.png`))) {
  console.error(
    `  No ${MODE} baselines in ${baselines}.\n` +
      `  Capture them with:  npm run visual -- ${MODE === "headless" ? "--headless " : ""}--update\n` +
      `  Baselines are per mode: a windowed Chrome and ANGLE headless do not draw the same pixels.\n`,
  );
  process.exit(1);
}

const results = [];
for (const shot of SHOTS) {
  await goTo(shot.page);
  let box = await evaluate(FRAME);
  if (!box) {
    results.push({ name: shot.name, error: "no book rendered" });
    continue;
  }

  let note = "";
  if (shot.back) {
    for (let i = 0; i < shot.back; i++) {
      await evaluate(
        `[...document.querySelectorAll('button')].find(x => /prev/i.test(x.getAttribute('aria-label') || ''))?.click()`,
      );
      await sleep(1800);
    }
    box = await evaluate(FRAME);
  }
  if (shot.fold) {
    const { achieved } = await holdFoldAt(shot.fold.p, shot.fold.dir, box);
    if (achieved === null || Math.abs(achieved - shot.fold.p) > PROGRESS_TOLERANCE) {
      await releaseDrag(box);
      results.push({
        name: shot.name,
        error: `could not hold the fold at p=${shot.fold.p} (reached ${achieved === null ? "no fold" : achieved.toFixed(3)})`,
      });
      continue;
    }
    note = `p=${achieved.toFixed(3)}`;
  }

  const { png, settled, waited } = await shootStable(box);
  if (!settled) note = `${note}${note ? " " : ""}(never settled after ${waited}ms)`.trim();
  const file = join(baselines, `${shot.name}.png`);

  if (UPDATE) {
    writeFileSync(file, png);
    results.push({ name: shot.name, wrote: png.length, note });
  } else if (!existsSync(file)) {
    results.push({ name: shot.name, error: "no baseline — run with --update" });
  } else {
    const diff = await compare(readFileSync(file), png);
    if (diff.sizeChanged) {
      writeFileSync(join(output, `${shot.name}.png`), png);
      results.push({ name: shot.name, error: `size changed: ${diff.sizeChanged}`, note });
    } else {
      const failed = diff.share > PIXEL_BUDGET;
      if (failed) {
        writeFileSync(join(output, `${shot.name}.png`), png);
        // A mask of what moved, which is far easier to read than two pictures side by side.
        await sharp(diff.mask, {
          raw: { width: diff.width, height: diff.height, channels: 1 },
        })
          .png()
          .toFile(join(output, `${shot.name}.diff.png`));
      }
      results.push({ name: shot.name, diff, failed, note });
    }
  }

  if (shot.fold) await releaseDrag(box);
}

/* — the real tween, so timing coverage is not quietly traded away —————— */

let tween = null;
{
  await send("Page.navigate", { url: `${ORIGIN}/b/${SLUG}?debug=perf#page=30` });
  await send("Page.bringToFront").catch(() => {});
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    if (await evaluate(READY)) break;
  }
  await sleep(2200);
  await evaluate(
    `[...document.querySelectorAll('button')].find(x => /next/i.test(x.getAttribute('aria-label') || ''))?.click()`,
  );
  await sleep(2200);
  tween = await evaluate(`(() => {
    const head = document.querySelector('.fb-perf')?.children?.[0]?.textContent ?? '';
    const num = (re) => { const m = head.match(re); return m ? Number(m[1]) : null; };
    return { frames: num(/tween (\\d+) frames/), worst: num(/worst ([\\d.]+)ms/), dropped: num(/(\\d+) dropped/) };
  })()`);
}

ws.close();
chrome.kill();

/* — report ————————————————————————————————————————————— */

let bad = 0;
for (const r of results) {
  if (r.error) {
    bad++;
    console.log(`  ✗ ${r.name.padEnd(22)} ${r.error}`);
  } else if (r.wrote !== undefined) {
    console.log(`  + ${r.name.padEnd(22)} ${(r.wrote / 1024).toFixed(0)}KB ${r.note}`);
  } else {
    const { share, looseShare, worst } = r.diff;
    if (r.failed) bad++;
    console.log(
      `  ${r.failed ? "✗" : "✓"} ${r.name.padEnd(22)} ` +
        `${(share * 100).toFixed(4)}% clustered (budget ${(PIXEL_BUDGET * 100).toFixed(2)}%), ` +
        `${(looseShare * 100).toFixed(4)}% incl. speckle, worst channel ${worst}  ${r.note}`,
    );
  }
}

const tweenOk = tween && tween.frames >= 30 && tween.worst !== null && tween.worst < 50;
if (!tween || tween.frames === null) {
  console.log(`\n  ✗ real tween: no reading — the perf overlay said nothing`);
  bad++;
} else {
  console.log(
    `\n  ${tweenOk ? "✓" : "✗"} real tween: ${tween.frames} frames, worst ${tween.worst}ms, ` +
      `${tween.dropped} dropped  (needs ≥30 frames and <50ms)`,
  );
  if (!tweenOk) bad++;
}

if (UPDATE) {
  console.log(`\n  baselines written to ${baselines}\n`);
  process.exit(0);
}
console.log(
  bad === 0
    ? `\n  ${results.length} shots match, and the tween is real\n`
    : `\n  ${bad} problem(s). Actual and diff images in ${output}\n`,
);
process.exit(bad === 0 ? 0 : 1);
