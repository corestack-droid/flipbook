/**
 * Does the vertex shader agree with `wrap.ts`?
 *
 *   npm run curl:mirror
 *   npm run curl:mirror -- --headless
 *
 * `wrap.ts` and `leaf.vert.ts` are the same function written twice — one in
 * TypeScript, where `wrap.test.ts` can hold it to the radius-zero identity and to
 * arc-length conservation, and one in GLSL, where the reader actually sees it. The
 * tests only protect what ships if the two are the same, and nothing about writing
 * them side by side makes that true. So this measures it.
 *
 * The trick is to use the page texture as a readout channel rather than adding a
 * debug path to the shipped shader. Each face is uploaded as a gradient encoding
 * `(u, v, which-face)`, so the colour at a pixel says which material point of the
 * sheet is there. Then for a set of page coordinates:
 *
 *   1. `wrap()` and `project()` in Node predict where that point lands on screen.
 *   2. The pixel there is read and decoded.
 *   3. It has to be the point we asked about.
 *
 * If the shader's deformation, its perspective divide, its face selection or its
 * verso mirroring differ from the TypeScript by more than a pixel, the decoded
 * coordinate is somebody else's and this fails.
 *
 * Only unoccluded points are tested, and the reason each is safe is written at the
 * generator below. A hidden point would be read as whatever is in front of it, which
 * is a failure that says nothing about the shader.
 */
import sharp from "sharp";
import {
  bind,
  cornerX,
  arcY,
  crease,
  originFor,
  progressFrom,
  spineFor,
} from "../packages/fold/src/index.js";
import { compensate, project, radius, wrap } from "../packages/curl/src/wrap.js";
import { arg, awaitProbe, bundle, has, launch, serve } from "./curl-harness.mjs";

const HEADLESS = has("--headless");

/**
 * How far, in pixels, the shader may have put a material point from where `wrap.ts`
 * says it goes.
 *
 * Measured in *screen* space, and the first version of this got that wrong in a way
 * worth recording, because the wrong version looked more direct.
 *
 * It compared material points: predict where page coordinate M lands, read that pixel,
 * decode the coordinate M′ actually there, and require M ≈ M′. The base and inverted
 * regions passed at well under a design unit. The barrel failed everywhere, by 2.3 to
 * 3.6 units — consistently, on every fold, which looks exactly like a formula that has
 * drifted.
 *
 * It has not. On the barrel the sheet is turning away from the reader, so a whole band
 * of material compresses into very few pixels: near the crossover the surface is
 * almost edge-on and `d(screen)/d(material)` falls to `cos θ`. Rounding a predicted
 * position to a whole pixel is then worth `0.5 / |cos θ|` in material terms, which at
 * the sampled angles is two to three units on its own. The comparison was measuring
 * its own rounding, amplified by foreshortening, and no tolerance on material distance
 * can separate that from a real defect — tight enough to catch a bug is tight enough
 * to fail on grazing geometry.
 *
 * So it goes the other way round now: decode M′, run it back through `wrap` and
 * `project`, and require it to land on the pixel it was read from. That is the claim
 * worth making — the shader put this material point where the TypeScript says it goes —
 * and it carries no amplification, because both sides are screen positions.
 *
 * The bound comes from the instrument, not from taste. The readout is one 8-bit channel
 * per axis, so a single least-significant bit is `560/255 = 2.2` design units across the
 * page and `792/255 = 3.1` down it — and the sRGB round trip is good to about one LSB
 * (§7 measured worst 2 over a whole page, mean 0.2). Added in quadrature that is 3.8px
 * of irreducible readout noise, plus half a pixel of sampling and about 0.2px for the
 * mesh's flat triangles cutting the corner off a curve.
 *
 * A finer tolerance than that is not a stricter test, it is a test that fails on its own
 * quantisation — which is what the 1.5px first attempt did, uniformly, on every fold.
 * Packing more bits per axis does not rescue it either: the round trip is lossy at the
 * bottom of each channel, so a two-byte encoding puts the error in the *high* byte and
 * gets worse, not better.
 *
 * **One number for three regions was the defect.** A single flat 4px failed on its own noise —
 * reproducibly, on `0de1bcc`, at 4.18 to 8.01px, with nothing wrong behind any of it. The reasoning
 * above derives 3.8px from one LSB, which is right *for a flat sheet facing the reader at one design
 * unit per pixel*, and no region on screen is quite that:
 *
 *   - the **base** is closest, and measures worst 5.71px — the page is drawn larger than one pixel
 *     per design unit, so an LSB of material error buys more than an LSB of screen error;
 *   - the **inverted** flap carries `X - n(2s - piR)`, and that `2s` doubles how far a mis-decoded
 *     material point travels — worst 8.01px, almost exactly twice the base, as the algebra says;
 *   - the **barrel** amplifies by `1/cos theta` toward the crossover, which is the effect the
 *     paragraph above describes at length and then did not put in the bound.
 *
 * So each region gets its own, and each is calibrated between two measured populations rather than
 * argued for. Correct code against the same shader with `uRadius` scaled by 1.08 — one line of the
 * fault table below, chosen because it perturbs the geometry without changing which pixels are
 * legible:
 *
 *                  correct     radius +8%     bound
 *     base            5.71           5.71       6.5     (radius does not move the flat region)
 *     barrel          5.36          12.47       6.5
 *     inverted        8.01          16.47       9.0
 *
 * The populations are 2.1x apart on the barrel and 1.6x on the inverted flap, and each bound sits
 * between them.
 *
 * A per-sample Jacobian bound was tried first and rejected, which is worth recording because it is
 * the more principled-looking option. Propagating one LSB through `wrap` gives a mathematically
 * honest allowance per sample — and it *absorbs the fault*, because where the geometry amplifies
 * quantisation it amplifies a radius error by nearly the same factor. Under the 8% break the worst
 * ratio moved from 0.73 to 0.85 of its own bound, and the position check went blind while still
 * reporting healthy-looking numbers. An instrument whose bound grows with the defect cannot see the
 * defect.
 *
 * The base bound is deliberately no tighter than the barrel's despite having room: a radius error is
 * the wrong fault to calibrate a flat region against, so 6.5 there rests on the noise measurement
 * alone, and should be tightened only against a fault that actually moves the base.
 *
 * What this catches was established by breaking the shader on purpose, one way at a time,
 * rather than argued for. Re-run against the per-region bounds, since moving a tolerance without
 * re-running this table is the one thing the last line of this comment forbids:
 *
 *   perspective divide removed              FAIL   position, 17.22px = 2.65x
 *   verso sampled unmirrored                FAIL   position            (not re-run)
 *   reflection missing its halfTurn term    FAIL   position            (not re-run)
 *   curl radius off by 8%                   FAIL   position,  9.92px = 1.53x
 *   barrel normal sign flipped              FAIL   normal, 2.000 against a 0.12 bound
 *
 * Worst headroom on correct code is 0.89x, so the nearest fault clears the nearest sample by 1.4x.
 * Two lines were not re-run and are marked as such rather than being quietly presented as current;
 * both are position faults of the same kind as the two that were, and both moved position by more
 * than the radius break did when the table was first built.
 *
 * The last line was a hole until the shader grew a normal output. `gl_FrontFacing` decides
 * which page a fragment shows, so the interpolated normal reaches the screen only through
 * the shading — and while there was no shading it reached the screen not at all. Four
 * FAILs on position were not coverage of the normal, and it took a flipped sign passing
 * cleanly to make that obvious.
 *
 * Do not raise either tolerance without re-running the whole table.
 */
/**
 * Per-region bound, in screen pixels. See the calibration table above.
 *
 * Keyed by the same `group` the samples are filed under, so a region that gains its own generator
 * has to gain its own measured bound rather than inheriting somebody else's.
 */
const SCREEN_TOLERANCE = {
  base: 6.5,
  barrel: 6.5,
  inverted: 9.0,
};

/**
 * How far the shader's normal may sit from the one `wrap.ts` predicts, as a distance
 * between unit vectors.
 *
 * 0.12 is loose, and for a reason with two parts. The normal is interpolated linearly
 * across a flat triangle while the true one rotates along an arc, so mid-cell it is off
 * by roughly half the cell's angular width — about 0.07 at 64 columns and the peak
 * radius. And it is read back through an 8-bit channel, worth 0.008 more.
 *
 * It is nowhere near loose enough to miss what it is for: a flipped sign is 2.0 away, and
 * the barrel normal sign flip that passed every earlier version of this check now fails
 * it by a factor of sixteen.
 */
const NORMAL_TOLERANCE = 0.12;

/** Page size in design units, and the spread it sits in. Round, so pixels line up. */
const PAGE = { w: 560, h: 792 };
const FRAME = { w: PAGE.w * 2, h: PAGE.h };
const CENTRE = { x: FRAME.w / 2, y: FRAME.h / 2 };

/** Which byte in the blue channel marks each face, so a readback names its texture. */
const FACE_MARK = { baseLeft: 0, leafFront: 90, leafBack: 170, baseRight: 250 };

const CASES = [
  { p: 0.3, dir: 1 },
  { p: 0.5, dir: 1 },
  { p: 0.7, dir: 1 },
  { p: 0.88, dir: 1 },
  { p: 0.5, dir: -1 },
];

/* — the gradient textures ————————————————————————————————— */

/**
 * `(u, v, face)` as an image.
 *
 * 256×256 is enough: the decode only has to identify a material point to within the
 * tolerance above, and a bigger texture would make the bilinear filter's contribution
 * smaller without making the test stronger.
 *
 * Written through the same sRGB round trip the pages take — uploaded as
 * SRGB8_ALPHA8, decoded to linear by the sampler, encoded back by the shader — so a
 * clean readback is also a second, independent confirmation of §7's colour pipeline
 * on the leaf path rather than only on a flat page.
 */
async function gradient(mark) {
  const size = 256;
  const raw = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const at = (y * size + x) * 3;
      raw[at] = Math.round((x / (size - 1)) * 255);
      raw[at + 1] = Math.round((y / (size - 1)) * 255);
      raw[at + 2] = mark;
    }
  }
  return sharp(raw, { raw: { width: size, height: size, channels: 3 } }).webp({ lossless: true }).toBuffer();
}

/* — the points to check ——————————————————————————————————— */

/**
 * Sample points on the sheet that nothing can be in front of.
 *
 * Three groups, one per branch of the deformation, each with its own reason to be
 * visible:
 *
 *   base      The part still lying flat. Visible except where the sheet folds back
 *             over it, which reaches `sMax − πR` past the crease — so points are taken
 *             further out than that, plus a margin.
 *   barrel    Only the far half, `θ > π/2`. The near half projects to the same place
 *             from lower down and loses; the far half is the nearest surface over that
 *             band and is what the reader sees. This half is also back-facing, so it
 *             checks the verso's mirrored sampling at the same time.
 *   inverted  Past the half turn, at `z = 2R`. The highest thing on the page, so never
 *             occluded by anything.
 *
 * The barrel is deliberately sampled away from `θ = π/2`: that is where screen-space
 * winding flips, `gl_FrontFacing` changes over, and which face is showing is genuinely
 * ambiguous within a triangle's width.
 */
function samples(line, r, sMax) {
  const { nx, ny, d } = line;
  const tangent = { x: ny, y: -nx };
  const reach = Math.max(0, sMax - Math.PI * r);
  const out = [];

  const push = (s, along, group) => {
    // A point on the crease, offset `s` along the normal and `along` down its length.
    const point = {
      x: nx * d + nx * s + tangent.x * along,
      y: ny * d + ny * s + tangent.y * along,
    };
    if (point.x < 4 || point.x > PAGE.w - 4 || point.y < 4 || point.y > PAGE.h - 4) return;
    out.push({ point, group });
  };

  for (const along of [-PAGE.h * 0.3, -PAGE.h * 0.1, 0, PAGE.h * 0.1, PAGE.h * 0.3]) {
    for (const t of [0.25, 0.5, 0.8]) push(-(reach + 30 + t * 120), along, "base");
    for (const frac of [0.62, 0.75, 0.9]) push(frac * Math.PI * r, along, "barrel");
    for (const frac of [0.15, 0.45, 0.8]) {
      push(Math.PI * r + frac * (sMax - Math.PI * r), along, "inverted");
    }
  }
  return out;
}

/** The deepest the flap reaches, over the page's four corners. */
function flapDepth(line) {
  return Math.max(
    ...[
      { x: 0, y: 0 },
      { x: PAGE.w, y: 0 },
      { x: PAGE.w, y: PAGE.h },
      { x: 0, y: PAGE.h },
    ].map((c) => c.x * line.nx + c.y * line.ny - line.d),
  );
}

/* — run ——————————————————————————————————————————————————— */

const rasters = [
  { name: "baseLeft", bytes: await gradient(FACE_MARK.baseLeft) },
  { name: "leafFront", bytes: await gradient(FACE_MARK.leafFront) },
  { name: "leafBack", bytes: await gradient(FACE_MARK.leafBack) },
  { name: "baseRight", bytes: await gradient(FACE_MARK.baseRight) },
];
const { js } = await bundle();

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>curl mirror</title>
<style>
  html, body { margin: 0; background: #000; }
  /* No padding: the clip starts at the canvas origin, so an image pixel is a design
     unit and a predicted position needs no second coordinate change to check. */
  #stage { width: max-content; }
  #gl { display: block; }
</style></head>
<body><div id="stage"><canvas id="gl"></canvas></div>
<script src="/probe.js"></script></body></html>`;

const { server, origin } = await serve({ html: HTML, js, rasters });
const browser = await launch({ headless: HEADLESS, width: FRAME.w, height: FRAME.h, dpr: 1 });
const bail = async (message, code = 1) => {
  console.error(`\n  ${message}\n`);
  browser.close();
  server.close();
  process.exit(code);
};

// `pageW`/`pageH` rather than a scale, so the design units here and in Node are the
// same numbers and a prediction is directly an image coordinate.
await browser.send("Page.navigate", {
  url: `${origin}/?mode=book&pageW=${PAGE.w}&pageH=${PAGE.h}&dpr=1`,
});
const probe = await awaitProbe(browser.evaluate, bail);
if (probe.page.w !== PAGE.w || probe.page.h !== PAGE.h) {
  await bail(`The harness drew a ${probe.page.w}x${probe.page.h} page, not ${PAGE.w}x${PAGE.h}`);
}
const gpu = await browser.gpu();

const rows = [];
const problems = [];

for (const testCase of CASES) {
  const { p, dir } = testCase;
  const cornerY = PAGE.h;
  const origin_ = originFor(dir, cornerY, PAGE);
  const bound = bind(
    { x: cornerX(p, dir, PAGE), y: arcY(p, cornerY) },
    cornerY,
    dir,
    PAGE,
  );
  const r = radius(progressFrom(bound.x, dir, PAGE), PAGE);
  /*
   * The compensated crease, because that is the one the renderer draws.
   *
   * Predicting from the raw `crease()` would put every sampled point tens of units away from
   * where the shader put it and report the whole flap as drift — a check failing on a shift it
   * knows about is worse than no check. This also means the compensation itself is covered:
   * apply it on one side only and this fails immediately.
   */
  const line = compensate(
    crease(origin_, bound),
    r,
    PAGE,
    spineFor(dir, PAGE),
  );
  const sMax = flapDepth(line);
  // The leaf's half of the spread, matching the renderer's own rule.
  const offsetX = dir > 0 ? PAGE.w : 0;

  const state = await browser.evaluate(`window.curlAt(${p}, ${dir})`);
  if (!state) {
    problems.push(`p=${p} dir=${dir}: the harness drew nothing`);
    continue;
  }
  // The renderer's crease has to be the one predicted from here, or the rest of this
  // is comparing two different folds and would fail for the wrong reason.
  for (const [key, expected] of [["nx", line.nx], ["ny", line.ny], ["d", line.d]]) {
    if (Math.abs(state.crease[key] - expected) > 1e-6) {
      problems.push(
        `p=${p} dir=${dir}: renderer crease ${key}=${state.crease[key]} against predicted ${expected}`,
      );
    }
  }

  /*
   * Two shots of the same fold, through the shader's two diagnostic outputs.
   *
   * Unshaded for the geometry: lighting multiplies the very channel the coordinate is
   * encoded in, so a shaded readback decodes brightness as position. Before the shader
   * grew this output, adding the diffuse term silently turned this whole check into a
   * measurement of the lamp.
   *
   * Normals for the normal. Nothing else in the suite can see `vNormal` — the face a
   * fragment shows is chosen by `gl_FrontFacing`, so the interpolated normal only reaches
   * the screen through the shading, and a sign flip in the GLSL passed every check here
   * until this existed.
   */
  const shoot = async (level) => {
    await browser.evaluate(`window.curlDebug(${level})`);
    const png = await browser.shoot({ x: 0, y: 0, width: FRAME.w, height: FRAME.h, scale: 1 });
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    return {
      info,
      at: (x, y) => {
        const i = (y * info.width + x) * info.channels;
        return [data[i], data[i + 1], data[i + 2]];
      },
    };
  };
  const plain = await shoot(1);
  const normals = await shoot(2);
  const info = plain.info;
  const pixel = plain.at;

  /** Screen position of a material point, through wrap.ts. */
  const toScreen = (material) => {
    const w = wrap(material, line, r);
    return {
      ...project({ x: w.pos.x + offsetX, y: w.pos.y, z: w.pos.z }, CENTRE),
      front: w.normal.z > 0,
    };
  };

  /*
   * Is the readout at this pixel unambiguous?
   *
   * Antialiasing and the bilinear filter blend across every silhouette edge, so a
   * sample landing on the leaf's free edge decodes a mixture of two faces — the first
   * run reported face marks of 190 and 230 where 170 and 250 meet, and read them as
   * the wrong page being on the wrong side. A blend is not a wrong answer, it is no
   * answer, so those samples are skipped rather than judged. Skipping is capped below
   * so the check cannot pass by discarding everything.
   */
  const clean = (x, y, mark) => {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (Math.abs(pixel(x + dx, y + dy)[2] - mark) > 6) return false;
      }
    }
    return true;
  };

  const points = samples(line, r, sMax);
  let checked = 0;
  let skipped = 0;
  const byGroup = {};

  for (const { point, group } of points) {
    const predicted = toScreen(point);
    const x = Math.round(predicted.x);
    const y = Math.round(predicted.y);
    if (x < 2 || y < 2 || x >= info.width - 2 || y >= info.height - 2) continue;

    const mark = group === "base"
      ? pixel(x, y)[2]
      : predicted.front
        ? FACE_MARK.leafFront
        : FACE_MARK.leafBack;

    if (!clean(x, y, mark)) {
      skipped++;
      continue;
    }
    const [red, green, blue] = pixel(x, y);
    if (group !== "base" && Math.abs(blue - mark) > 6) {
      problems.push(
        `p=${p} dir=${dir} ${group}: at (${x},${y}) the face mark is ${blue}, expected ${mark}` +
          ` — the wrong page is on this side of the sheet`,
      );
      continue;
    }

    // The verso samples at 1 − u, so undo that to recover the material point.
    const decoded = {
      x: (predicted.front ? red / 255 : 1 - red / 255) * PAGE.w,
      y: (green / 255) * PAGE.h,
    };
    // Back through the same deformation: the point the shader put here has to be a
    // point wrap.ts would put here too.
    const round = toScreen(decoded);
    const off = Math.hypot(round.x - x, round.y - y);
    // What this region is allowed, measured rather than derived — see the table above.
    const bound = SCREEN_TOLERANCE[group];
    // Reported as a fraction of the region's bound, so one number compares across regions that
    // are allowed very different absolute errors — and so headroom is visible before it runs out.
    const ratio = off / bound;

    byGroup[group] = byGroup[group] ?? { n: 0, worst: 0, worstNormal: 0, worstRatio: 0 };
    byGroup[group].n++;
    byGroup[group].worst = Math.max(byGroup[group].worst, off);
    byGroup[group].worstRatio = Math.max(byGroup[group].worstRatio, ratio);
    checked++;

    /*
     * And the normal at the same pixel.
     *
     * Compared against the one `wrap.ts` predicts for the material point the shader
     * itself said is there — so a position error and a normal error cannot cancel. The
     * shader flips the normal toward the reader on a back face, which is what the front
     * test reproduces here.
     */
    const [nr, ng, nb] = normals.at(x, y);
    const drawn = {
      x: (nr / 255) * 2 - 1,
      y: (ng / 255) * 2 - 1,
      z: (nb / 255) * 2 - 1,
    };
    const truth = wrap(decoded, line, r).normal;
    const facing = truth.z > 0 ? 1 : -1;
    const normalOff = Math.hypot(
      drawn.x - truth.x * facing,
      drawn.y - truth.y * facing,
      drawn.z - truth.z * facing,
    );
    byGroup[group].worstNormal = Math.max(byGroup[group].worstNormal, normalOff);
    if (normalOff > NORMAL_TOLERANCE) {
      problems.push(
        `p=${p} dir=${dir} ${group}: at (${x}, ${y}) the shader's normal is ` +
          `(${drawn.x.toFixed(3)}, ${drawn.y.toFixed(3)}, ${drawn.z.toFixed(3)}) but wrap.ts says ` +
          `(${(truth.x * facing).toFixed(3)}, ${(truth.y * facing).toFixed(3)}, ${(truth.z * facing).toFixed(3)})` +
          ` — ${normalOff.toFixed(3)} apart`,
      );
    }

    if (off > bound) {
      problems.push(
        `p=${p} dir=${dir} ${group}: the shader drew page (${decoded.x.toFixed(1)}, ${decoded.y.toFixed(1)})` +
          ` at (${x}, ${y}), but wrap.ts puts it at (${round.x.toFixed(1)}, ${round.y.toFixed(1)})` +
          ` — ${off.toFixed(2)}px apart, against ${bound.toFixed(1)}px allowed for ${group}` +
          ` (${ratio.toFixed(2)}x)`,
      );
    }
  }

  if (checked === 0) problems.push(`p=${p} dir=${dir}: no testable points`);
  // A check that skips most of its samples is a check that is not checking. Half is a
  // generous floor: silhouette edges are a small share of a page's area.
  if (skipped > checked) {
    problems.push(
      `p=${p} dir=${dir}: ${skipped} samples landed on an edge against ${checked} usable` +
        ` — the sample points need moving, not the tolerance`,
    );
  }
  rows.push({ p, dir, r, sMax, checked, skipped, byGroup });
}

console.log(`
  gpu    ${gpu}${HEADLESS ? "  (headless, angle)" : ""}
  page   ${PAGE.w}x${PAGE.h} design units, readout LSB ${(PAGE.w / 255).toFixed(2)}x${(PAGE.h / 255).toFixed(2)} units
  bound  base ${SCREEN_TOLERANCE.base}px  barrel ${SCREEN_TOLERANCE.barrel}px  inverted ${SCREEN_TOLERANCE.inverted}px; normals ${NORMAL_TOLERANCE}
`);
for (const row of rows) {
  const groups = Object.entries(row.byGroup)
    .map(
      ([g, s]) =>
        `${g} ${s.n} (${s.worst.toFixed(2)}px = ${s.worstRatio.toFixed(2)}x, N ${s.worstNormal.toFixed(3)})`,
    )
    .join("   ");
  console.log(
    `  p ${row.p.toFixed(2)} dir ${row.dir > 0 ? "+" : "-"}  R ${row.r.toFixed(1).padStart(5)}  ${groups}` +
      (row.skipped ? `   [${row.skipped} on edges]` : ""),
  );
}

browser.close();
server.close();

if (problems.length > 0) {
  console.error(
    `\n  FAIL  the shader and wrap.ts have drifted apart\n` +
      problems.slice(0, 12).map((p) => `        ${p}`).join("\n") +
      (problems.length > 12 ? `\n        …and ${problems.length - 12} more` : "") +
      `\n`,
  );
  process.exit(1);
}
console.log(
  `\n  PASS  ${rows.reduce((n, r) => n + r.checked, 0)} points across ${rows.length} folds;` +
    ` the shader is wrap.ts.\n`,
);
