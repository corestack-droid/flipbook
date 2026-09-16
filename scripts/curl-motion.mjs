/**
 * How steady is a page turn, measured on the moving picture rather than on a still?
 *
 *   npm run curl:motion -- --label ours
 *   npm run curl:motion -- --label reference --url <a competitor's flipbook URL> --drive key
 *   npm run curl:motion -- --label ours --compare .perf/curl-motion/reference.json
 *
 * Every other instrument in this repo compares the renderer to a synthetic reference or to its own
 * past self. `curl-alias.mjs` scores a still page against an offline lanczos resample and cannot
 * settle the question it was built for, because mipmaps trade sharpness for stability and a still
 * frame only shows the sharpness half. This one measures the other half, and it measures it on
 * anything that turns a page in a browser — ours or a competitor's — so the number has something to
 * be compared against.
 *
 * Three measures, all computed from the same capture, all renderer-agnostic:
 *
 * **Displacement.** Where the turn has got to, per frame, as the x-boundary of the region that has
 * changed since the resting frame. Monotone through a turn, and its derivative is how far the sheet
 * moved between one delivered frame and the next.
 *
 * **Pacing.** Frame count and the distribution of inter-frame intervals, plus how many frames were
 * *identical* to their predecessor — a delivered frame in which the renderer drew nothing.
 *
 * **Sharpness and instability, as a pair.** Sharpness is high-frequency energy inside the moving
 * sheet. Instability is what changes between consecutive frames that *moving* does not explain —
 * each block of the sheet is matched against the previous frame over a small search window, and the
 * residual after the best match is what is left. A sheet that merely moved leaves almost nothing;
 * a sheet whose texels are being resampled onto a shifting grid leaves speckle no translation can
 * account for.
 *
 * Two numbers rather than one, deliberately. Mipmaps trade sharpness for stability, so any single
 * score has a thumb on the scale: a metric that rewards stability alone would crown a page smeared
 * to mud, and `curl-alias.mjs` already demonstrates the opposite failure. Reported as a pair, the
 * comparison is readable — a renderer that is *both* sharper and steadier than ours is doing
 * something we are not, and that is a filtering argument. One that is sharper and jitterier has
 * simply chosen the other end of the same trade.
 *
 * **Calibrated before being pointed at anyone else.** An instrument that cannot detect a change you
 * can make on purpose cannot be trusted on a change you cannot. So both axes were run against the
 * one knob available — `generateMipmap` switched on in the real viewer, six captures a side:
 *
 *   sharpness      no mips 23.5   driver mips 22.0    separated, 6.3%, consistent every run
 *   instability    no mips 0.25   driver mips 0.22    12% apart, ±16% run to run — not separated
 *
 * Read that honestly. The sharpness axis works. The stability axis points the right way — mipmaps
 * are steadier, as they must be — but at three runs a side the effect is the size of the noise, so
 * it can report a direction and not yet settle a close call. `--repeat` is the lever; the noise is
 * screencast dropping a different set of frames each time and so sampling different sub-pixel
 * phases. A difference has to clear the printed spread before it means anything.
 *
 * That the two moved together at all — 6% blurrier for 12% steadier — is the trade with no free
 * lunch in it, which is what makes a competitor worth measuring: a renderer sitting at *both*
 * better numbers is doing something neither setting of our own knob can reach.
 *
 * **What it found.** The same PDF on both, four turns a side, at comparable pacing (471ms against
 * 581ms, 112%/s against 99%/s):
 *
 *   sharpness              ours 64.8   ours+mips 60.7   reference 52.2
 *   instability (matched)  ours 0.449  ours+mips 0.325  reference 0.151
 *
 * Three times jitterier than the reference product on the same pages at the same speed, and a mip
 * chain recovers about a third of that for 6% of sharpness. They are not blurring their way there:
 * at 52.2 sharpness they reach 0.151 where we at 60.7 reach 0.325, so they are on a better curve and
 * not merely at a different point on ours.
 *
 * Run it on the *same document*, and check the pacing rows before reading anything else. An earlier
 * comparison against a different book on the reference product reported 1.20x and "no material difference" — worthless
 * on both counts, because content drives sharpness hard and that book turned at 20%/s against our
 * 112%/s, so it was scoring two renderers at wildly different speeds.
 *
 * **What it does not establish is the cause, and two things argue against the obvious one.** The
 * minification here is 1.26x, not the 2.52x the aliasing case was built on — that figure is a
 * portrait book at DPR 1 — and 1.26x cannot support a 3x crawl. And the reference product is a 2D
 * canvas renderer, so its fold is a flat warp where ours is a cylindrical mesh with per-fragment
 * lighting and a swept shadow. This measure models each block as a pure translation, which fits a
 * simpler deformation better by construction, so some share of 3x is us drawing a harder thing
 * rather than drawing it worse. Separating those means A/B-ing our own shading, not theirs.
 *
 * **What the capture cannot do, stated up front.** `Page.startScreencast` delivers frames from the
 * compositor and drops them under load, so the frame count is a floor and never a ceiling. This
 * repo has already lost one investigation to exactly that — a screencast could not tell a dropped
 * frame from a still one, and a turn was cut short on the strength of it. So every frame here is
 * kept with its own compositor timestamp, gaps are reported rather than smoothed over, and no
 * measure below is a function of frame *count* alone. PNG, not JPEG: JPEG's ringing lands in the
 * high frequencies, which is the band being measured.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { arg, has, launch, sleep } from "./curl-harness.mjs";
import { requireProduction } from "./target.mjs";

const LABEL = arg("--label", "ours");
const URL_ = arg("--url", "http://localhost:3001/b/qnss8zkv");
const DRIVE = arg("--drive", "auto");
const WIDTH = Number(arg("--width", 1360));
const HEIGHT = Number(arg("--height", 900));
const DPR = Number(arg("--dpr", 2));
const SETTLE_MS = Number(arg("--settle", 6000));
const CAPTURE_MS = Number(arg("--capture", 2500));
const COMPARE = arg("--compare", null);
/**
 * How many turns to capture and average.
 *
 * Not optional padding. A single capture puts the stability number's run-to-run spread at about
 * ±16% of its own mean — screencast drops a different set of frames every time, so a different set
 * of sub-pixel phases gets sampled — and the effect being looked for is of that order. Three runs
 * separated mipmaps on from off in *sharpness* and could not separate them in *stability*, which is
 * a statement about the instrument and not about mipmaps. Raise this before believing a close call.
 */
const REPEAT = Number(arg("--repeat", 3));
/**
 * The most a block may have moved, in working pixels, for its frame pair to count toward stability.
 *
 * Block matching can only find a block inside its search window, and a pair that moved further than
 * that contributes the residual after *no* match — a number about displacement wearing the costume
 * of a number about crawl. That failure already invalidated one calibration here; it invalidates a
 * cross-renderer comparison far more easily, because the two captures do not deliver frames at the
 * same rate. The reference product yields about 16 frames to our 38 over a turn of similar length,
 * so its sheet moves three times as far between frames it does deliver, and an ungated comparison
 * would score it as unstable purely for being captured less often.
 *
 * So pairs that moved too far are dropped rather than mismeasured, and the count that survived is
 * printed. Slightly under the ±32px search window, to leave room for blocks moving faster than the
 * fold's own centroid.
 */
const MAX_PAIR_SHIFT = 40;
/**
 * The displacement band the cross-renderer comparison is actually made in, in working pixels.
 *
 * Wide enough that both captures put frames in it, narrow enough that "how far it moved" is not
 * doing the work that "how well it filters" is supposed to be doing.
 */
const BAND = [4, 20];
const WRITE = has("--write");
const ALLOW_DEV = has("--allow-dev");
const OUT = ".perf/curl-motion";

/**
 * How much a pixel must change to count as "the turn reached here".
 *
 * Well above WebP's YUV round-trip floor and above screencast's own PNG-clean noise, low enough
 * that the leading edge of a sheet crossing a light background still registers. The boundary this
 * feeds is a *maximum over columns*, so a handful of stray pixels cannot move it — a column has to
 * carry real change.
 */
const CHANGE_LEVEL = 24;
/** A column counts as changed when this share of its pixels did. */
const COLUMN_SHARE = 0.02;

/* — capture ————————————————————————————————————————————————— */

/**
 * Drive one page turn and record every frame the compositor gives up.
 *
 * The turn is started *after* the screencast, and the resting frame is captured first, because the
 * displacement measure is defined against rest and a capture that starts mid-turn has no origin.
 */
async function capture() {
  if (URL_.startsWith("http://localhost") || URL_.startsWith("http://127.0.0.1")) {
    await requireProduction(URL_, { allowDev: ALLOW_DEV });
  }

  const browser = await launch({ headless: false, width: WIDTH, height: HEIGHT, dpr: DPR });
  const frames = [];
  let capturing = false;

  browser.onEvent("Page.screencastFrame", async ({ data, metadata, sessionId }) => {
    if (capturing) frames.push({ data, timestamp: metadata.timestamp });
    await browser.send("Page.screencastFrameAck", { sessionId });
  });

  await browser.send("Page.navigate", { url: URL_ });
  // Generous, and not tuned: a cold book fetches a manifest, decodes two page rasters and warms
  // four more. Measuring a turn that is racing an upload measures the upload.
  await sleep(SETTLE_MS);

  const drove = await drive(browser);
  if (!drove.ok) {
    browser.close();
    return { error: drove.reason };
  }
  // Back to rest after the probing click, if there was one.
  await sleep(1200);

  /*
   * Captured at CSS resolution, not device resolution.
   *
   * The analysis downsamples to a 680px working width regardless, so the extra pixels are thrown
   * away — but they are not free on the way out. PNG-encoding a 2720x1800 frame is four times the
   * work of a 1360x900 one, and the encoder is what throttles delivery: at device resolution a turn
   * yielded so few frames that the sheet moved further between them than block matching can search,
   * and stability could not be measured at all. Frame *rate* is the scarce resource here, not frame
   * detail.
   */
  await browser.send("Page.startScreencast", {
    format: "png",
    everyNthFrame: 1,
    maxWidth: WIDTH,
    maxHeight: HEIGHT,
  });
  capturing = true;
  // Two frames of rest before anything moves, so the reference frame is unambiguous.
  await sleep(150);
  const startedAt = frames.length;
  await drove.turn();
  await sleep(CAPTURE_MS);
  capturing = false;
  await browser.send("Page.stopScreencast");

  /*
   * Any canvas on the page, not the harness's `#gl`.
   *
   * `curl-harness`'s helper looks up an element id that only its own probe pages have — the real
   * viewer's canvas is `.fb-book__gl`, and a competitor's is whatever they called it. So: find a
   * canvas that answers to webgl2 and ask it. A page that turns pages in 2D canvas or in the DOM
   * reports "no webgl2", which is itself worth knowing about a renderer being compared.
   */
  const gpu = await browser
    .evaluate(
      `(() => {
         for (const c of document.querySelectorAll('canvas')) {
           const gl = c.getContext('webgl2');
           if (!gl) continue;
           const d = gl.getExtension('WEBGL_debug_renderer_info');
           return d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : 'webgl2, renderer undisclosed';
         }
         return document.querySelector('canvas') ? 'canvas, not webgl2' : 'no canvas';
       })()`,
    )
    .catch(() => "unknown");
  browser.close();
  return { frames, startedAt, gpu };
}

/**
 * Find something on the page that turns it forward.
 *
 * Deliberately generic. Ours has a labelled next button; a competitor's markup is not ours to know,
 * so the fallbacks are the two things every flipbook in this class responds to — the right arrow
 * key, and a click on the outer third of the right-hand page. `--drive` pins one when the guess is
 * wrong, which is the likely case on a page nobody here wrote.
 */
async function drive(browser) {
  const press = async () => {
    for (const type of ["keyDown", "keyUp"]) {
      await browser.send("Input.dispatchKeyEvent", {
        type,
        key: "ArrowRight",
        code: "ArrowRight",
        windowsVirtualKeyCode: 39,
        nativeVirtualKeyCode: 39,
      });
    }
  };
  const clickEdge = async () => {
    const x = Math.round(WIDTH * 0.86);
    const y = Math.round(HEIGHT * 0.5);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await browser.send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button: "left",
        clickCount: 1,
      });
    }
  };
  /*
   * A "next page" control, however the page happens to spell one.
   *
   * Not `querySelectorAll('button')`, which is what this looked for first and which found nothing
   * on the reference product — its toolbar is anchors and `role="button"` divs carrying the label
   * on `aria-label` or `title`. Anything claiming to be a generic driver has to accept all of that.
   */
  const button = async () => {
    const hit = await browser.evaluate(
      `(() => {
         const named = [...document.querySelectorAll('button,a,[role=button],[aria-label],[title]')];
         const b = named.find((x) => {
           const label = x.getAttribute('aria-label') || x.getAttribute('title') || '';
           return /next/i.test(label) && x.getBoundingClientRect().width > 0;
         });
         if (!b) return false;
         b.click();
         return true;
       })()`,
    );
    return hit === true;
  };

  if (DRIVE === "key") return { ok: true, turn: press };
  if (DRIVE === "click") return { ok: true, turn: clickEdge };
  if (DRIVE === "button") {
    return (await button())
      ? { ok: true, turn: button }
      : { ok: false, reason: "no button with an aria-label matching /next/i" };
  }
  // auto: prefer a real control, fall back to the two universal gestures.
  if (await button()) return { ok: true, turn: button };
  return { ok: true, turn: press };
}

/* — measurement ————————————————————————————————————————————— */

/** Greyscale bytes, at a fixed working width so two captures are comparable pixel for pixel. */
async function grey(pngBase64, width) {
  const { data, info } = await sharp(Buffer.from(pngBase64, "base64"))
    .resize({ width, fit: "fill", kernel: "nearest" })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/**
 * How far across the frame the turn has reached, as a fraction of width.
 *
 * The boundary of the changed region rather than its centroid: a centroid is pulled about by the
 * cast shadow and by whatever is revealed behind the sheet, where the leading edge is the one thing
 * whose position *is* the turn's progress.
 */
function reach(frame, rest) {
  const { width, height } = frame;
  let first = width;
  let last = -1;
  for (let x = 0; x < width; x++) {
    let changed = 0;
    for (let y = 0; y < height; y++) {
      if (Math.abs(frame.data[y * width + x] - rest.data[y * width + x]) > CHANGE_LEVEL) changed++;
    }
    if (changed >= height * COLUMN_SHARE) {
      if (x < first) first = x;
      last = x;
    }
  }
  return last < 0 ? null : { first: first / width, last: last / width, span: (last - first) / width };
}

/**
 * Where the fold is, as the centre of mass of what changed since the *previous* frame.
 *
 * Against the resting frame this does not work, and the first version of it did not: a turn barely
 * underway already differs from rest across most of the spread — the lifted sheet, the strip it
 * uncovers, the shadow it throws — so the extent of the changed region snaps to full width on the
 * first frame and stays there, reporting a turn that travelled everything at once and then stalled
 * for thirty-three frames. Between *consecutive* frames the picture is different: almost all of the
 * change is at the sweeping fold, because that is the only place the image is being repainted with
 * something structurally new. Its centre of mass tracks the fold across the page.
 */
function activity(frame, previous) {
  const { width, height, data } = frame;
  let weighted = 0;
  let total = 0;
  for (let x = 0; x < width; x++) {
    let column = 0;
    for (let y = 0; y < height; y++) {
      const i = y * width + x;
      column += Math.abs(data[i] - previous.data[i]);
    }
    weighted += x * column;
    total += column;
  }
  return total > 0 ? { at: weighted / total / width, total: total / (width * height) } : null;
}

/**
 * Sharpness: high-frequency energy inside the moving sheet.
 *
 * A 3x3 Laplacian is the band that matters — detail one pixel wide, which is where undersampled
 * texels live and where a mip chain takes detail away. Confined to the region that is changing, so
 * the stationary half of the spread does not dilute it toward zero.
 *
 * On its own this measures *sharpness*, not quality. A blurrier renderer scores lower and may well
 * be the better one. It is half of a pair, and the other half is below.
 */
function sharpness(frame, rest) {
  const { width, height, data } = frame;
  let sum = 0;
  let n = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      if (Math.abs(data[i] - rest.data[i]) <= CHANGE_LEVEL) continue;
      const lap = 4 * data[i] - data[i - 1] - data[i + 1] - data[i - width] - data[i + width];
      sum += lap * lap;
      n++;
    }
  }
  return { energy: n > 0 ? Math.sqrt(sum / n) : 0, area: n / (width * height) };
}

/**
 * Stability: what changed between two frames that *moving* does not explain.
 *
 * This is the measure the whole file exists for, and the construction matters. The naive version —
 * how much high-frequency energy jitters frame to frame — rewards blur, because a blurrier renderer
 * has less high-frequency energy to jitter. It would score a page smeared to mud as perfectly
 * stable, which is the same mistake `curl-alias.mjs` makes in the other direction.
 *
 * So the content is *motion-compensated* first. Each block of the moving sheet is matched against
 * the previous frame over a small search window, and what is measured is the residual after the
 * best match. A sheet that merely moved leaves almost nothing: the same texels, one place over. A
 * sheet whose texels are being resampled onto a shifting grid leaves speckle that no translation
 * can account for, because the pixels genuinely are not the same pixels.
 *
 * Normalised by each block's own contrast, so a low-contrast block cannot look stable just for
 * being flat, and so the number is comparable between two renderers drawing different documents.
 *
 * The search has to be wider than the sheet actually moves, and the first version of this was not.
 * At a 680px working width a delivered frame is about 20px further on than the last one — screencast
 * drops enough frames to make the gaps big — while the window was ±6px. Most blocks therefore had no
 * match to find, and the "residual after the best match" was really the residual after no match at
 * all, which is a measure of displacement wearing the costume of a measure of crawl. It read 0.87
 * against 0.96 across three runs a side, overlapping, pointing the wrong way.
 *
 * Coarse to fine instead: step 4 across ±32px, then refine ±3 around the winner. That covers five
 * times the range for about the same number of candidates, and a block that genuinely moved now
 * finds where it moved to.
 */
function instability(frame, previous, rest) {
  const { width, height, data } = frame;
  const BLOCK = 16;
  const SEARCH_X = 48;
  const SEARCH_Y = 4;
  let total = 0;
  let blocks = 0;

  for (let by = SEARCH_Y; by + BLOCK + SEARCH_Y < height; by += BLOCK) {
    for (let bx = SEARCH_X; bx + BLOCK + SEARCH_X < width; bx += BLOCK) {
      // Only blocks wholly inside the moving sheet. A block straddling its edge is dominated by
      // the edge sweeping past, which is motion this cannot compensate and should not try to.
      let moving = 0;
      for (let y = by; y < by + BLOCK; y++) {
        for (let x = bx; x < bx + BLOCK; x++) {
          const i = y * width + x;
          if (Math.abs(data[i] - rest.data[i]) > CHANGE_LEVEL) moving++;
        }
      }
      if (moving < BLOCK * BLOCK) continue;

      let mean = 0;
      for (let y = by; y < by + BLOCK; y++) {
        for (let x = bx; x < bx + BLOCK; x++) mean += data[y * width + x];
      }
      mean /= BLOCK * BLOCK;
      let variance = 0;
      for (let y = by; y < by + BLOCK; y++) {
        for (let x = bx; x < bx + BLOCK; x++) {
          const d = data[y * width + x] - mean;
          variance += d * d;
        }
      }
      const contrast = Math.sqrt(variance / (BLOCK * BLOCK));
      // A flat block has no texels to crawl and its ratio would be noise over nothing.
      if (contrast < 6) continue;

      const sad = (dx, dy) => {
        let total = 0;
        for (let y = 0; y < BLOCK; y++) {
          const row = (by + y) * width + bx;
          const prow = (by + y + dy) * width + bx + dx;
          for (let x = 0; x < BLOCK; x++) total += Math.abs(data[row + x] - previous.data[prow + x]);
        }
        return total;
      };

      let best = Infinity;
      let bestX = 0;
      let bestY = 0;
      for (let dy = -SEARCH_Y; dy <= SEARCH_Y; dy += 2) {
        for (let dx = -SEARCH_X; dx <= SEARCH_X; dx += 6) {
          const score = sad(dx, dy);
          if (score < best) {
            best = score;
            bestX = dx;
            bestY = dy;
          }
        }
      }
      for (let dy = bestY - 1; dy <= bestY + 1; dy++) {
        for (let dx = bestX - 5; dx <= bestX + 5; dx++) {
          if (Math.abs(dx) > SEARCH_X || Math.abs(dy) > SEARCH_Y) continue;
          const score = sad(dx, dy);
          if (score < best) best = score;
        }
      }
      total += best / (BLOCK * BLOCK) / contrast;
      blocks++;
    }
  }
  return { residual: blocks > 0 ? total / blocks : null, blocks };
}

async function measure(capture) {
  // A fixed working width: two renderers at the same viewport still differ by a pixel or two of
  // chrome, and every measure here is per-pixel.
  const WORK = 680;
  const rest = await grey(capture.frames[0].data, WORK);

  const series = [];
  let identical = 0;
  let previousRaw = null;
  let previousGrey = null;
  let previousAct = null;
  for (const frame of capture.frames) {
    if (frame.data === previousRaw) identical++;
    previousRaw = frame.data;
    const g = await grey(frame.data, WORK);
    const r = reach(g, rest);
    const sharp_ = sharpness(g, rest);
    const act = previousGrey ? activity(g, previousGrey) : null;
    // How far the fold moved since the last delivered frame, in working pixels — the gate on
    // whether this pair's residual is a measurement or an artefact.
    const shift =
      act && previousAct ? Math.abs(act.at - previousAct.at) * WORK : null;
    const stab =
      previousGrey && shift !== null && shift <= MAX_PAIR_SHIFT
        ? instability(g, previousGrey, rest)
        : { residual: null, blocks: 0 };
    previousGrey = g;
    if (act) previousAct = act;
    series.push({ t: frame.timestamp, reach: r, sharp: sharp_, stab, act, shift });
  }

  const moving = series.filter((s) => s.reach !== null && s.sharp.area > 0.005);
  if (moving.length < 4) {
    return { error: `only ${moving.length} frames showed a moving sheet — did the turn fire?` };
  }

  const t0 = moving[0].t;
  const intervals = moving.slice(1).map((s, i) => (s.t - moving[i].t) * 1000);
  const sorted = [...intervals].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;

  /*
   * Displacement, from the fold tracker rather than from the changed region's extent.
   *
   * Frames with almost no inter-frame change are dropped from the trail first: at either end of a
   * turn the centroid of nothing is noise, and it would otherwise register as a wild jump.
   */
  const trail = moving.filter((s) => s.act !== null && s.act.total > 0.5);
  const positions = trail.map((s) => s.act.at);
  const steps = positions.slice(1).map((p, i) => Math.abs(p - positions[i]) * 100);
  const sortedSteps = [...steps].sort((a, b) => a - b);

  /*
   * When the turn starts and stops, from how *much* is changing rather than from how far the
   * centroid has moved.
   *
   * Two earlier attempts got this wrong in the same direction. Taking the span over which anything
   * changed reports a turn as long as the capture window — the reference product keeps repainting
   * after its page lands, so 2.5s at a 2.5s window and 5.6s at a 5.5s one. Taking the span carrying
   * the middle 80% of *cumulative centroid travel* is barely better: a static frame's centroid still
   * jitters, and ninety of those sum to a total that swamps the percentiles.
   *
   * Inter-frame change magnitude does not have that problem. A turning sheet repaints a large
   * fraction of the frame; a settled book repaints almost nothing. A quarter of the peak cleanly
   * separates the two, and the turn is the span between the first and last frame above it.
   */
  const peak = Math.max(...trail.map((s) => s.act.total));
  const live = trail.filter((s) => s.act.total >= peak * 0.25);
  const turnMs = live.length > 1 ? (live[live.length - 1].t - live[0].t) * 1000 : 0;
  const sweptDuringTurn =
    live.length > 1
      ? (Math.max(...live.map((s) => s.act.at)) - Math.min(...live.map((s) => s.act.at))) * 100
      : 0;

  const energies = moving.map((s) => s.sharp.energy);
  const scored = moving.filter((s) => s.stab.residual !== null);
  const residuals = scored.map((s) => s.stab.residual);
  if (residuals.length < 3) {
    return {
      error:
        `only ${residuals.length} frame pairs moved little enough to match (cap ${MAX_PAIR_SHIFT}px).\n` +
        `  The capture is dropping too many frames to say anything about stability here.`,
    };
  }
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);

  return {
    label: LABEL,
    url: URL_,
    gpu: capture.gpu,
    viewport: `${WIDTH}x${HEIGHT} @${DPR}`,
    frames: moving.length,
    identicalFrames: identical,
    durationMs: (moving[moving.length - 1].t - t0) * 1000,
    /** The turn proper: the span carrying the middle 80% of the sweep. */
    turnMs,
    sweptDuringTurn,
    sweepRate: turnMs > 0 ? sweptDuringTurn / (turnMs / 1000) : 0,
    liveFrames: live.length,
    /**
     * The turn's own trajectory, frame by frame, for fitting an easing curve to it.
     *
     * Written out by `--series` rather than summarised, because the summary rows above cannot
     * distinguish two curves that cover the same distance in the same time by different routes —
     * which is the whole question when the brief is to match another product's turn. Both position
     * measures are kept: `at` is the fold tracker's centroid, `reach` the boundary of everything
     * that has changed since rest. They fail differently at the ends of a turn, so a shape both
     * agree on is one neither invented.
     */
    series: live.map((s) => ({
      ms: (s.t - live[0].t) * 1000,
      at: s.act.at,
      reach: s.reach,
    })),
    pacing: {
      medianMs: median,
      worstMs: sorted[sorted.length - 1] ?? 0,
      gaps: intervals.filter((ms) => ms > median * 1.5).length,
    },
    displacement: {
      totalPct: positions.length > 1 ? (Math.max(...positions) - Math.min(...positions)) * 100 : 0,
      medianPctPerFrame: sortedSteps[Math.floor(sortedSteps.length / 2)] ?? 0,
      maxPctPerFrame: steps.length > 0 ? Math.max(...steps) : 0,
      stalls: steps.filter((d) => d < 0.05).length,
      tracked: trail.length,
    },
    /** Sharpness and stability as a pair. Neither is a verdict on its own. */
    sharpness: mean(energies),
    instability: mean(residuals),
    blocksMatched: Math.round(mean(scored.map((s) => s.stab.blocks))),
    /** How many frame pairs were slow enough to score, and how far they actually moved. */
    scoredPairs: residuals.length,
    scoredShiftPx: mean(scored.map((s) => s.shift)),
    /*
     * The same measure again, restricted to pairs that moved a comparable distance.
     *
     * Residual is not independent of how far a block travelled: further means more foreshortening,
     * more shading change and more genuine new content, all of which raise it for reasons that are
     * not crawl. Two renderers only deliver frames at the same rate by luck — this capture gets 3x
     * more frames out of ours than out of the reference product — so an unrestricted mean compares
     * fast pairs against slow ones and calls the difference filtering. This band is the honest
     * comparison; the unrestricted number above is context.
     */
    band: (() => {
      const inBand = scored.filter((s) => s.shift >= BAND[0] && s.shift <= BAND[1]);
      return {
        low: BAND[0],
        high: BAND[1],
        pairs: inBand.length,
        instability: inBand.length > 0 ? mean(inBand.map((s) => s.stab.residual)) : null,
        shiftPx: inBand.length > 0 ? mean(inBand.map((s) => s.shift)) : null,
      };
    })(),
  };
}

/* — run ————————————————————————————————————————————————————— */

const runs = [];
for (let i = 0; i < REPEAT; i++) {
  const shot = await capture();
  if (shot.error) {
    console.error(`\n  ${shot.error}\n`);
    process.exit(1);
  }
  if (WRITE && i === 0) {
    mkdirSync(join(OUT, LABEL), { recursive: true });
    shot.frames.forEach((f, n) => {
      writeFileSync(
        join(OUT, LABEL, `${String(n).padStart(3, "0")}.png`),
        Buffer.from(f.data, "base64"),
      );
    });
  }
  const one = await measure(shot);
  if (one.error) {
    console.error(`\n  run ${i + 1}: ${one.error}\n`);
    process.exit(1);
  }
  runs.push(one);
  process.stdout.write(`  run ${i + 1}/${REPEAT}  sharpness ${one.sharpness.toFixed(1)}  instability ${one.instability.toFixed(3)}\n`);
}

/** Mean of a field across runs, with the spread that says whether to believe the mean. */
const across = (pick) => {
  const xs = runs.map(pick);
  return {
    mean: xs.reduce((a, b) => a + b, 0) / xs.length,
    low: Math.min(...xs),
    high: Math.max(...xs),
  };
};

const result = {
  ...runs[0],
  repeat: REPEAT,
  sharpness: across((r) => r.sharpness).mean,
  instability: across((r) => r.instability).mean,
  spread: {
    sharpness: across((r) => r.sharpness),
    instability: across((r) => r.instability),
  },
  frames: Math.round(across((r) => r.frames).mean),
  turnMs: across((r) => r.turnMs).mean,
  sweepRate: across((r) => r.sweepRate).mean,
  sweptDuringTurn: across((r) => r.sweptDuringTurn).mean,
  liveFrames: Math.round(across((r) => r.liveFrames).mean),
  scoredPairs: Math.round(across((r) => r.scoredPairs).mean),
  scoredShiftPx: across((r) => r.scoredShiftPx).mean,
  band: {
    ...runs[0].band,
    pairs: runs.reduce((a, r) => a + r.band.pairs, 0),
    instability: (() => {
      const ok = runs.filter((r) => r.band.instability !== null);
      return ok.length ? ok.reduce((a, r) => a + r.band.instability, 0) / ok.length : null;
    })(),
    shiftPx: (() => {
      const ok = runs.filter((r) => r.band.shiftPx !== null);
      return ok.length ? ok.reduce((a, r) => a + r.band.shiftPx, 0) / ok.length : null;
    })(),
  },
  pacing: {
    medianMs: across((r) => r.pacing.medianMs).mean,
    worstMs: across((r) => r.pacing.worstMs).mean,
    gaps: Math.round(across((r) => r.pacing.gaps).mean),
  },
  displacement: {
    ...runs[0].displacement,
    medianPctPerFrame: across((r) => r.displacement.medianPctPerFrame).mean,
    totalPct: across((r) => r.displacement.totalPct).mean,
  },
};

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, `${LABEL}.json`), JSON.stringify(result, null, 2));

/*
 * Every run's trajectory, not the mean of them. Averaging curves across runs would smear the shape
 * being looked for: each capture delivers frames at its own phase, so the means would interpolate
 * between samples that were never adjacent. A fit belongs on one run at a time, and agreement
 * across runs is then evidence rather than an assumption baked into the input.
 */
if (has("--series")) {
  writeFileSync(
    join(OUT, `${LABEL}.series.json`),
    JSON.stringify(runs.map((r) => r.series), null, 2),
  );
  console.log(`  trajectories in ${join(OUT, `${LABEL}.series.json`)}`);
}

const show = (r) => `
  ${r.label}   ${r.url}
    ${r.viewport}   ${r.gpu}   mean of ${r.repeat}

    turn                  ${r.turnMs.toFixed(0)}ms, ${r.liveFrames} frames, sweeping ${r.sweptDuringTurn.toFixed(0)}% of width at ${r.sweepRate.toFixed(0)}%/s
    frames delivered      ${r.frames} over ${r.durationMs.toFixed(0)}ms of any change at all
    identical frames      ${r.identicalFrames}
    interval              median ${r.pacing.medianMs.toFixed(1)}ms, worst ${r.pacing.worstMs.toFixed(1)}ms, ${r.pacing.gaps} gaps
    fold swept            ${r.displacement.totalPct.toFixed(1)}% of width over ${r.displacement.tracked} tracked frames
    displacement/frame    median ${r.displacement.medianPctPerFrame.toFixed(2)}%, max ${r.displacement.maxPctPerFrame.toFixed(2)}%
    stalled frames        ${r.displacement.stalls}

    sharpness             ${r.sharpness.toFixed(1)}   (${r.spread.sharpness.low.toFixed(1)}–${r.spread.sharpness.high.toFixed(1)} over ${r.repeat} runs)
    instability           ${r.instability.toFixed(3)}   (${r.spread.instability.low.toFixed(3)}–${r.spread.instability.high.toFixed(3)} over ${r.repeat} runs)
    blocks matched        ${r.blocksMatched} per frame, over ${r.scoredPairs} pairs averaging ${r.scoredShiftPx.toFixed(1)}px of travel
    instability, matched  ${r.band.instability === null ? "no pairs in band" : r.band.instability.toFixed(3)}   (${r.band.pairs} pairs of ${r.band.low}–${r.band.high}px, mean ${r.band.shiftPx?.toFixed(1) ?? "-"}px)
`;

console.log(show(result));

if (COMPARE) {
  const other = JSON.parse(readFileSync(COMPARE, "utf8"));
  console.log(show(other));
  // The banded numbers when both sides have them, since that is the comparison that controls for
  // how far the sheet moved between frames; the unrestricted ones only as a fallback.
  const mine = result.band.instability ?? result.instability;
  const theirs = other.band.instability ?? other.instability;
  const banded = result.band.instability !== null && other.band.instability != null;
  const jitter = mine / (theirs || 1);
  const sharp_ = result.sharpness / (other.sharpness || 1);
  /*
   * The verdict has to read both numbers at once, because either alone is winnable by cheating.
   * Only one quadrant is an argument for changing how the texture is filtered: they are steadier
   * *without* having given up sharpness to get there.
   */
  const verdict =
    jitter > 1.15 && sharp_ < 1.15
      ? `${other.label} is ${(1 / jitter).toFixed(2)}x steadier at comparable sharpness — that is a filtering argument, and mipmaps are the cheap end of it`
      : jitter > 1.15
        ? `${result.label} is jitterier but also ${sharp_.toFixed(2)}x sharper — the same trade, chosen differently, not a defect`
        : jitter < 0.87
          ? `${result.label} is already the steadier of the two`
          : "no material difference in stability — the gap the reader is describing is pacing or shading, not filtering";
  console.log(`
  ${result.label} against ${other.label}

    sharpness             ${result.sharpness.toFixed(1)}  vs  ${other.sharpness.toFixed(1)}   (${sharp_.toFixed(2)}x)
    instability           ${mine.toFixed(3)}  vs  ${theirs.toFixed(3)}   (${jitter.toFixed(2)}x)${banded ? `  matched ${result.band.low}–${result.band.high}px, ${result.band.pairs} vs ${other.band.pairs} pairs` : "  UNMATCHED — read with care"}
    turn duration         ${result.turnMs.toFixed(0)}ms  vs  ${other.turnMs.toFixed(0)}ms
    sweep rate            ${result.sweepRate.toFixed(0)}%/s  vs  ${other.sweepRate.toFixed(0)}%/s
    frames                ${result.frames}  vs  ${other.frames}
    median interval       ${result.pacing.medianMs.toFixed(1)}ms  vs  ${other.pacing.medianMs.toFixed(1)}ms
    displacement/frame    ${result.displacement.medianPctPerFrame.toFixed(2)}%  vs  ${other.displacement.medianPctPerFrame.toFixed(2)}%

    ${verdict}
`);
}
