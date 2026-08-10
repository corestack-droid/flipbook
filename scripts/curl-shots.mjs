/**
 * What the curl actually looks like, at held progresses.
 *
 *   npm run curl:shots                  # writes .perf/curl-shots/*.png
 *   npm run curl:shots -- --headless
 *   npm run curl:shots -- --serve       # leave it running so a corner can be dragged
 *
 * Phase 3 of WEBGL_CURL.md ends at "drag a corner; the silhouette should already look
 * right", and this is where you look. Not a regression suite — there are no baselines
 * here and it asserts nothing about pixels. It asserts the two things a picture cannot
 * show you, and then hands you the pictures:
 *
 *   - the progress drawn is the progress asked for, read back off `debugState()`
 *     rather than assumed. `visual.mjs` learned this the hard way: `bind` pulls a
 *     pointer back to the furthest fold that will not tear the sheet off its spine, so
 *     an aimed 0.93 came out as 0.889. A shot mislabelled with the geometry it is not
 *     showing is worse than no shot.
 *   - the radius is zero at both ends of the turn, which is what makes the first and
 *     last frame identical to the DOM's and the handoff invisible.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { arg, awaitProbe, bundle, has, launch, pages, serve, sleep } from "./curl-harness.mjs";

const HEADLESS = has("--headless");
const SERVE = has("--serve");
const OUT = ".perf/curl-shots";

/** How close the achieved progress must be to the one asked for. From visual.mjs. */
const PROGRESS_TOLERANCE = 0.01;

/*
 * The set.
 *
 * Early, at the halfway crease, and late — plus the two ends, which are the frames the
 * DOM has to take back without a step. 0.97 is in because the viewer has a defect
 * whole seconds long in its history that every shot up to 0.88 missed: the strip along
 * the spine is the last thing to appear, so anything that changes at the moment a page
 * lands is invisible to a snapshot taken before then.
 *
 * One backward turn, because the backward path assembles the spread from the other
 * side and has had its own bugs.
 */
const SHOTS = [
  { name: "curl-p00", p: 0, dir: 1 },
  { name: "curl-p15", p: 0.15, dir: 1 },
  { name: "curl-p30", p: 0.3, dir: 1 },
  { name: "curl-p50", p: 0.5, dir: 1 },
  { name: "curl-p70", p: 0.7, dir: 1 },
  { name: "curl-p88", p: 0.88, dir: 1 },
  { name: "curl-p97", p: 0.97, dir: 1 },
  { name: "curl-p100", p: 1, dir: 1 },
  { name: "curl-back-p50", p: 0.5, dir: -1 },
];

/*
 * Four consecutive pages, in the order the harness expects: the stationary page, the
 * turning leaf's recto, its verso, and the page revealed underneath. Consecutive on
 * purpose — the fixture prints its own page number, so a face wired to the wrong page
 * says so in the picture rather than needing to be inferred.
 */
const slug = arg("--slug", "qnss8zkv");
const rasters = pages(slug, [
  "0029.screen.webp",
  "0030.screen.webp",
  "0031.screen.webp",
  "0032.screen.webp",
]);
const { js, probeKb, shippedKb } = await bundle();

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>curl silhouette</title>
<style>
  html, body { margin: 0; background: #101014; }
  /* The desk the book sits on, so the leaf's silhouette is judged against something
     rather than against black. Deliberately flat — a photograph would hide exactly the
     aliasing on the curl's long diagonal edge that this is for. */
  #stage { padding: 40px; width: max-content; background: #101014; }
  #gl { display: block; touch-action: none; }
</style></head>
<body><div id="stage"><canvas id="gl"></canvas></div>
<script src="/probe.js"></script></body></html>`;

const { server, origin } = await serve({ html: HTML, js, rasters });
const url = `${origin}/?mode=book&scale=${arg("--scale", "0.35")}&dpr=${arg("--dpr", "1")}`;

if (SERVE) {
  console.log(`\n  Drag a corner: ${url}\n  Ctrl-C to stop.\n`);
  await new Promise(() => {});
}

const browser = await launch({ headless: HEADLESS, width: 1400, height: 1100, dpr: 1 });
const bail = async (message, code = 1) => {
  console.error(`\n  ${message}\n`);
  browser.close();
  server.close();
  process.exit(code);
};

await browser.send("Page.navigate", { url });
const probe = await awaitProbe(browser.evaluate, bail);
const gpu = await browser.gpu();
// The first-paint of four page textures, off the critical path of any shot.
await sleep(400);

mkdirSync(OUT, { recursive: true });
const clip = { x: 40, y: 40, width: probe.width, height: probe.height, scale: 1 };

const rows = [];
const problems = [];

for (const shot of SHOTS) {
  const state = await browser.evaluate(`window.curlAt(${shot.p}, ${shot.dir})`);
  if (!state) {
    problems.push(`${shot.name}: the harness drew nothing`);
    continue;
  }

  const achieved = state.p ?? 0;
  const drift = Math.abs(achieved - shot.p);
  // Same rule visual.mjs holds itself to: a shot that cannot be landed within
  // tolerance fails rather than quietly recording different geometry.
  if (drift > PROGRESS_TOLERANCE) {
    problems.push(
      `${shot.name}: asked for p=${shot.p}, drew p=${achieved.toFixed(4)} (drift ${drift.toFixed(4)})`,
    );
  }
  // The hard requirement from §3.5. Both ends of a turn must land flat, because that
  // is the frame the DOM hands over and takes back.
  if ((shot.p === 0 || shot.p === 1) && state.radius > 1e-6) {
    problems.push(`${shot.name}: radius is ${state.radius}, must be 0 at either end`);
  }

  writeFileSync(join(OUT, `${shot.name}.png`), await browser.shoot(clip));
  rows.push({
    name: shot.name,
    asked: shot.p,
    drew: achieved,
    radius: state.radius,
    crease: state.crease,
  });
}

console.log(`
  gpu         ${gpu}${HEADLESS ? "  (headless, angle)" : ""}
  page        ${probe.page.w}x${probe.page.h} design units, peak radius ${probe.state.peakRadius.toFixed(1)}
  curl bundle ${shippedKb.toFixed(1)}KB minified, unminified probe ${probeKb.toFixed(1)}KB
  written     ${OUT}/
`);
for (const row of rows) {
  const n = row.crease ? `n=(${row.crease.nx.toFixed(3)}, ${row.crease.ny.toFixed(3)}) d=${row.crease.d.toFixed(1)}` : "flat";
  console.log(
    `  ${row.name.padEnd(14)} p ${row.drew.toFixed(4)}  R ${row.radius.toFixed(2).padStart(6)}  ${n}`,
  );
}

browser.close();
server.close();

if (problems.length > 0) {
  console.error(`\n  FAIL\n${problems.map((p) => `        ${p}`).join("\n")}\n`);
  process.exit(1);
}
console.log(`\n  ${rows.length} shots, every one at the progress it claims.\n`);
