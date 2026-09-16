/**
 * Keyboard, focus, reduced motion, offline, and the accessibility tree.
 *
 *   npm run a11y -- --url http://localhost:3001/b/<id>
 *
 * Desktop only, and deliberately so. Mobile touch, iOS Safari and VoiceOver are a separate
 * problem needing a different driver and real hardware; claiming them from an emulated
 * desktop Chrome would be worse than leaving them on the backlog, which is where they are.
 *
 * Everything here is deterministic — a key either turns the page or it does not — so this
 * gates in CI alongside the behavioural half of the acceptance run.
 */
import { spawn } from "node:child_process";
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

const BOOK = arg("--url", "http://localhost:3001/b/qnss8zkv");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await requireProduction(BOOK, { allowDev: has("--allow-dev") });

const port = 9560 + Math.floor(Math.random() * 40);
const chrome = spawn(
  CHROME,
  [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=/tmp/a11y-${port}`,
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
await send("Runtime.enable");
await send("Network.enable");
await send("Accessibility.enable");

const READY = `(() => {
  const paper = document.querySelector('.fb-page.is-loaded');
  const frame = document.querySelector('.fb-book__frame');
  return Boolean(paper && frame && frame.getBoundingClientRect().width > 200);
})()`;
const PAGE = `Number((location.hash.match(/page=(\\d+)/) || [])[1] ?? NaN)`;

/**
 * How long to wait for a keyed turn to finish and write its hash.
 *
 * A lone unprompted turn runs at `flipMs * 2.4`, which is 1680ms at the default — so the 1800ms this
 * used to wait left 120ms of margin, and the 2200ms for a Home/End jump was fine only because a jump
 * is not a tween. Generous on purpose: this suite asks whether a key works, never how fast, so there
 * is nothing to be gained by waiting the minimum and a false failure to be had by cutting it fine.
 */
const PAST_A_TURN = 2600;

async function load(hash = "#page=20") {
  await send("Page.navigate", { url: `${BOOK}?t=${Date.now()}${hash}` });
  await send("Page.bringToFront").catch(() => {});
  for (let i = 0; i < 60; i++) {
    await sleep(400);
    if (await evaluate(READY)) break;
  }
  await sleep(2000);
}

/** A real key press, through the browser's own input pipeline. */
async function press(key, code = key) {
  const common = { key, code, windowsVirtualKeyCode: keyCode(key), nativeVirtualKeyCode: keyCode(key) };
  await send("Input.dispatchKeyEvent", { type: "keyDown", ...common });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
}
function keyCode(key) {
  return {
    ArrowRight: 39, ArrowLeft: 37, PageDown: 34, PageUp: 33,
    Home: 36, End: 35, Escape: 27, Tab: 9, "/": 191, f: 70,
  }[key] ?? 0;
}

const checks = [];
const skipped = [];

const record = (name, ok, detail) => {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? "✓" : "✗"} ${name.padEnd(38)} ${detail}`);
};

/**
 * Skip a check this book cannot pass by design, and say so.
 *
 * There is exactly one such case and it is worth being loud about. The book is a canvas: the page's
 * text layer, link layer and images are never painted, so a screen reader finds no page content and
 * there is nothing to select. That is not a bug in this suite and not a bug in the viewer — it is a
 * stated product decision, and the accessible text belongs outside the canvas rather than under it.
 * See the accessibility note in the README.
 *
 * Skipped rather than passed, and counted separately rather than silently. A suite that
 * quietly stops asserting something is worse than one that fails: the failure gets fixed, the
 * silence gets shipped.
 */
const skip = (name, why) => {
  skipped.push({ name, why });
  console.log(`  ~ ${name.padEnd(38)} skipped — ${why}`);
};

console.log(`\n  ${BOOK}\n`);

/*
 * Refuse a document this suite cannot describe, rather than reporting its own assumptions as the
 * book's failures.
 *
 * Nearly every check below starts at `#page=20` and steps two pages either way, and the Home/End
 * check asserts the last page is past 50. Point it at a 20-page book and five checks fail — arrow
 * keys, Home/End, both reduced-motion checks and the offline turn — every one of them because the
 * fixed targets run off the end of a short document, and not one of them because anything is
 * wrong. It read as five accessibility regressions.
 *
 * The length is established by asking the book rather than by fetching a manifest: End goes to the
 * last page whatever the document is, which is one navigation and no assumption about how the page
 * count is served.
 */
const MIN_PAGES = 56;
await load("#page=1");
await press("End");
await sleep(1200);
const lastPage = await evaluate(PAGE);
if (!Number.isFinite(lastPage) || lastPage < MIN_PAGES) {
  console.error(
    `  This suite needs a document of at least ${MIN_PAGES} pages and this one has ` +
      `${Number.isFinite(lastPage) ? lastPage : "an unreadable number of"} pages.\n\n` +
      `  Its checks start at page 20 and step two pages either way, and the Home/End check\n` +
      `  asserts the last page is past 50. On a shorter book those targets fall off the end and\n` +
      `  the suite reports its own arithmetic as five accessibility failures.\n\n` +
      `  Use the 60-page fixture:\n` +
      `    npm run a11y\n` +
      `  or pass a document at least that long with --url.\n`,
  );
  chrome.kill();
  process.exit(1);
}

/* — keyboard ——————————————————————————————————————————— */

await load("#page=20");
for (const [key, expected] of [
  ["ArrowRight", +2],
  ["ArrowLeft", -2],
  ["PageDown", +2],
  ["PageUp", -2],
]) {
  const before = await evaluate(PAGE);
  await press(key);
  await sleep(PAST_A_TURN);
  const after = await evaluate(PAGE);
  record(`key ${key}`, after - before === expected, `page ${before} → ${after} (wanted ${expected > 0 ? "+" : ""}${expected})`);
}

{
  await press("End");
  await sleep(PAST_A_TURN);
  const end = await evaluate(PAGE);
  await press("Home");
  await sleep(PAST_A_TURN);
  const home = await evaluate(PAGE);
  record("keys Home / End", end > 50 && home === 1, `End → ${end}, Home → ${home}`);
}

/* — focus ——————————————————————————————————————————————
 *
 * Reachability and a visible ring, not a fixed order: the order is a design decision and
 * asserting one would freeze the toolbar's layout. What matters is that a keyboard reaches
 * every control, that each has a name, and that focus can be seen.
 */
{
  await load("#page=20");
  const reached = [];
  for (let i = 0; i < 14; i++) {
    await press("Tab");
    /*
     * Long enough for the ring to finish arriving.
     *
     * At 120ms this reported one control without a focus ring on one run and none on the
     * next. The ring is a transitioned box-shadow, and read too early it is still `none` —
     * so the check was measuring its own timing. A flaky accessibility check is worse than
     * no check: it gets muted, and then the day the ring really goes missing nobody looks.
     */
    await sleep(350);
    const focused = await evaluate(`(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const style = getComputedStyle(el);
      const ring = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
      const shadow = style.boxShadow !== 'none';
      return {
        tag: el.tagName.toLowerCase(),
        name: el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 20) || '',
        visible: ring || shadow,
      };
    })()`);
    if (focused) reached.push(focused);
  }
  const unnamed = reached.filter((f) => !f.name);
  const invisible = reached.filter((f) => !f.visible);
  record("Tab reaches the controls", reached.length >= 4, `${reached.length} focus stops`);
  record("every focus stop has a name", unnamed.length === 0, unnamed.length ? `${unnamed.length} unnamed: ${unnamed.map((f) => f.tag).join(", ")}` : "all named");
  record(
    "focus is visible",
    invisible.length === 0,
    invisible.length
      ? `${invisible.length} without a ring: ${invisible.map((f) => `<${f.tag}> "${f.name}"`).join(", ")}`
      : "outline or shadow on each",
  );
}

/* — the accessibility tree ————————————————————————————— */

{
  const { result } = await send("Accessibility.getFullAXTree");
  const nodes = result?.nodes ?? [];
  const named = (n) => (n.name?.value ?? "").trim().length > 0;
  const buttons = nodes.filter((n) => n.role?.value === "button" && n.ignored !== true);
  const nameless = buttons.filter((n) => !named(n));
  record(
    "AX tree: buttons are named",
    buttons.length > 0 && nameless.length === 0,
    `${buttons.length} buttons, ${nameless.length} without a name`,
  );
  const images = nodes.filter((n) => n.role?.value === "image" && n.ignored !== true);
  const altless = images.filter((n) => !named(n));
  record(
    "AX tree: page images have alt text",
    altless.length === 0,
    `${images.length} images, ${altless.length} without alt`,
  );
  /*
   * Selectable page text — asserted on both paths now, which it was not.
   *
   * This used to skip whenever a renderer was live, and said so loudly on the grounds that a suite
   * which quietly stops asserting something is worse than one that fails. That was the right way to
   * record the loss, and the loss is now repaired: the text layer is `visibility: visible` with
   * `opacity: 0` at rest instead of `visibility: hidden`, so it is in the accessibility tree, it
   * hit-tests, and a selection or `window.find` reaches it, while painting nothing over the canvas.
   *
   * Transparent is the whole trick, and it was measured rather than assumed: merely `visible` moved
   * the page-edge stack's raster by 0.40% on a resting cover, and Chrome does not paint a fully
   * transparent subtree, so `opacity: 0` returns the differing-pixel count to zero. `curl:live`'s
   * one-painter check was taught the same distinction.
   *
   * `curlState()` is still read, but only to label which path produced the pass — the assertion is
   * the same either way, because the reader's access to the words should not depend on their GPU.
   */
  const curl = await evaluate(
    `Boolean(window.flipbook && window.flipbook.curlState && window.flipbook.curlState())`,
  );
  const text = await evaluate(`document.querySelectorAll('.fb-page__text span').length`);
  /*
   * Reachability, not just presence. Spans that exist but cannot be hit-tested are the failure this
   * check is really about, and counting them would not notice. `elementFromPoint` at a span's own
   * centre has to come back inside the text layer.
   */
  const reachable = await evaluate(`(() => {
    const span = document.querySelector('.fb-page__text span');
    if (!span) return false;
    const r = span.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return Boolean(hit && hit.closest('.fb-page__text'));
  })()`);
  record(
    "selectable page text",
    text > 0 && reachable === true,
    `${text} text spans, ${reachable ? "hit-testable" : "NOT hit-testable"}` +
      ` (${curl ? "canvas renderer live" : "no WebGL2 on this machine"})`,
  );
}

/* — reduced motion ————————————————————————————————————— */

{
  await send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await load("#page=20");
  const honoured = await evaluate(`matchMedia('(prefers-reduced-motion: reduce)').matches`);

  const before = await evaluate(PAGE);
  /*
   * Timed to the page changing, not to the fold animation ending.
   *
   * Honoured properly, there *is* no fold animation: the tween runs a single frame and
   * commits, so `is-folding` may never be observed true. Waiting for it to go from true to
   * false reported "no turn observed" against a correct implementation. What a reader
   * experiences is how long until the page has turned, which is what this measures — and it
   * reads the same whether the turn animates or not.
   */
  const elapsed = await evaluate(`new Promise((done) => {
    const page = () => Number((location.hash.match(/page=(\\d+)/) || [])[1] ?? NaN);
    const from = page();
    const started = performance.now();
    const tick = () => {
      if (page() !== from) return done(Math.round(performance.now() - started));
      if (performance.now() - started > 4000) return done(-1);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  })`);
  await sleep(600);
  const after = await evaluate(PAGE);

  record("reduced motion is reported to the page", honoured === true, `matchMedia → ${honoured}`);
  record("the page still turns under reduced motion", after - before === 2, `page ${before} → ${after}`);
  /*
   * The finding, stated as a check so it cannot be forgotten: the fold's own tween is driven
   * in JavaScript from `flipMs` and never consults the media query, so a reader who has asked
   * their system for less motion still gets the full animation. The CSS honours it for the
   * chrome's transitions; the page turn is not CSS.
   *
   * Left as a failing check rather than fixed here, because shortening the turn is a change
   * to the animation and that call is the owner's, not this script's.
   */
  record(
    "the turn is immediate under reduced motion",
    elapsed >= 0 && elapsed < 300,
    elapsed < 0 ? "the page never changed" : `${elapsed}ms to the page changing (wanted under 300ms)`,
  );
  await send("Emulation.setEmulatedMedia", { features: [] });
}

/* — offline ————————————————————————————————————————————
 *
 * Not a claim of offline support. The question is narrower and worth answering: once a
 * spread is on screen and its neighbours are warmed, does losing the network break the
 * turn that is already possible, or does the viewer carry on?
 */
{
  await load("#page=20");
  await sleep(1500); // let warming finish
  await send("Network.emulateNetworkConditions", {
    offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
  });
  const before = await evaluate(PAGE);
  await press("ArrowRight");
  await sleep(2000);
  const after = await evaluate(PAGE);
  const blank = await evaluate(
    `[...document.querySelectorAll('.fb-slot--left .fb-page, .fb-slot--right .fb-page')].filter((p) => !p.classList.contains('is-loaded')).length`,
  );
  record("a warmed turn survives going offline", after - before === 2, `page ${before} → ${after}`);
  record("no blank page after that turn", blank === 0, `${blank} slot(s) without a loaded image`);

  const errors = await evaluate(`(() => {
    window.__errs = window.__errs || [];
    return window.__errs.length;
  })()`);
  record("no unhandled error on the offline turn", errors === 0, `${errors} recorded`);
  await send("Network.emulateNetworkConditions", {
    offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  });
}

ws.close();
chrome.kill();

const failed = checks.filter((c) => !c.ok);
console.log(`\n  ${checks.length - failed.length}/${checks.length} checks pass`);
if (failed.length > 0) console.log(`  failing: ${failed.map((f) => f.name).join(", ")}`);
if (skipped.length > 0) {
  // Stated in the summary as well as inline, so a passing run cannot be mistaken for a run
  // that asserted everything.
  console.log(
    `  ${skipped.length} skipped by design: ${skipped.map((s) => s.name).join(", ")}\n` +
      `    This book renders its pages to canvas, so the accessibility it gives up is the\n` +
      `    accessibility this suite exists to check. Not a pass — an exemption.`,
  );
}
console.log(
  `\n  on the backlog, not tested here:\n` +
    `    · mobile touch and iOS Safari — a different engine and gesture model, and real hardware\n` +
    `    · VoiceOver and NVDA — an AX tree with names is necessary and not sufficient\n`,
);
process.exit(failed.length > 0 ? 1 : 0);
