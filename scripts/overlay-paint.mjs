/**
 * Does an authored overlay reach the screen?
 *
 *   npm run overlay:paint
 *   npm run overlay:paint -- --headless
 *
 * `.fb-page__overlays` carries `z-index: 5`, which reads as "above the canvas at 4" and was not:
 * that 5 resolves inside the *slot's* stacking context, and the slot sits at 2. So for as long as
 * the canvas has been the painter, every video, iframe, audio control and authored hotspot has been
 * behind the render — invisible, and unlike the text layer, deliberately placed by somebody.
 *
 * A z-index cannot be argued about from the stylesheet, because the answer depends on which
 * ancestor established the stacking context. So this counts pixels instead. An existing overlay
 * box is given a solid fill, the frame is captured, and the fill is looked for. Then the slot is
 * forced back to `z-index: 2` — the value the fix changed — and the same measurement is taken on
 * the same build, in the same window, on the same frame. One number is the defect and the other is
 * the fix, and nothing else differs between them.
 *
 * Both halves matter. Finding the colour proves the overlay paints; *losing* it again under the old
 * z-index proves this test is measuring the rule under discussion rather than something else that
 * happens to be true.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { arg, has, launch, sleep } from "./curl-harness.mjs";
import { requireProduction } from "./target.mjs";

const HEADLESS = has("--headless");
const OUT = ".perf/overlay";
/** The fixture with authored overlays. Page 3 of `ovl60fix1` carries an embed and a link. */
const BOOK = arg("--url", "http://localhost:3001/b/ovl60fix1#page=3");

/**
 * A colour nothing else in the book uses, so counting it cannot pick up page content.
 *
 * Pure magenta: the fixture's palette is greys and golds on paper white, and the stage is a flat
 * neutral. Matched with a tolerance rather than exactly, because the frame is composited through a
 * transform and a fractional device-pixel edge antialiases.
 */
const FILL = { r: 255, g: 0, b: 255 };
const TOLERANCE = 24;

/** Below this many matching pixels, a fill of ~1.5% of the frame has not arrived. */
const MIN_PIXELS = 200;

await requireProduction(new URL(BOOK).origin);

const browser = await launch({ headless: HEADLESS, width: 1360, height: 900, dpr: 2 });
mkdirSync(OUT, { recursive: true });

const results = [];

try {
  await browser.send("Page.navigate", { url: BOOK });
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    if (await browser.evaluate("Boolean(window.flipbook)")) break;
  }
  // The overlay layer is built with the page slot, so give the spread a moment to mount.
  await sleep(1200);

  /*
   * Fill whatever is actually on top inside the overlay, not the overlay box itself.
   *
   * The first version of this filled `.fb-ov` and counted zero — and concluded the fix had failed.
   * It had not: an `embed` overlay contains a full-size `.fb-ov__play` button, so the box's own
   * background is behind its own child. `elementFromPoint` at the box's centre names the element a
   * pixel there would come from, which is exactly the thing whose colour is worth asserting on.
   *
   * Recorded because the wrong version looked more direct, and because a test that fills a covered
   * element reports the same zero whether the overlay is behind a canvas or not — it could not have
   * told the defect from the fix.
   */
  const target = await browser.evaluate(`(() => {
    const box = document.querySelector('.fb-page__overlays .fb-ov');
    if (!box) return null;
    const r = box.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) ?? box;
    const paint = box.contains(top) ? top : box;
    paint.style.background = 'rgb(255, 0, 255)';
    paint.style.opacity = '1';
    const pr = paint.getBoundingClientRect();
    return {
      kind: box.className,
      filled: paint.className || paint.tagName,
      w: Math.round(pr.width),
      h: Math.round(pr.height),
    };
  })()`);

  if (!target) {
    console.error(`\n  No overlay box on this page. Is ${BOOK} the fixture with overlays?\n`);
    process.exit(1);
  }

  const count = async (label) => {
    await sleep(300);
    const png = await browser.shoot();
    writeFileSync(join(OUT, `${label}.png`), png);
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    let hits = 0;
    for (let i = 0; i < data.length; i += info.channels) {
      if (
        Math.abs(data[i] - FILL.r) <= TOLERANCE &&
        Math.abs(data[i + 1] - FILL.g) <= TOLERANCE &&
        Math.abs(data[i + 2] - FILL.b) <= TOLERANCE
      ) {
        hits++;
      }
    }
    return hits;
  };

  const lifted = await count("lifted");

  /*
   * Now put the slot back where it was. Written as an inline style on the slot itself, which beats
   * the stylesheet's rule without editing it — so the comparison is against the shipped CSS rather
   * than against a second build.
   */
  await browser.evaluate(`(() => {
    for (const slot of document.querySelectorAll('.fb-slot--left, .fb-slot--right')) {
      slot.style.zIndex = '2';
    }
    return true;
  })()`);
  const behind = await count("behind");

  results.push(
    ["overlay paints when its slot is lifted", lifted >= MIN_PIXELS, `${lifted} px of fill`],
    [
      "and is lost again at the old z-index",
      behind < MIN_PIXELS,
      `${behind} px of fill with the slot back at 2`,
    ],
  );

  console.log(
    `\n  overlay  ${target.kind}  ·  filled ${target.filled}  ${target.w}x${target.h} css px\n`,
  );
  for (const [name, ok, detail] of results) {
    console.log(`  ${ok ? "✓" : "✗"} ${name.padEnd(42)} ${detail}`);
  }
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n  ${passed}/${results.length} checks pass`);
  console.log(`  shots in ${OUT}/\n`);
  if (passed !== results.length) process.exit(1);
} finally {
  await browser.close();
}
