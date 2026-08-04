/**
 * Capture and attribute a Chrome performance trace of a page turn.
 *
 * The `?debug=perf` overlay answers "how bad is it"; this answers "what is
 * spending the time". It drives a real, GPU-backed Chrome — headless caps the
 * frame rate on its own and makes every configuration look identical, which is
 * how a previous round of measurements came out meaningless.
 *
 *   node scripts/trace.mjs                       # scripted drag, default book
 *   node scripts/trace.mjs --url <book url>
 *   node scripts/trace.mjs --manual              # you drive; 12s of recording
 *   node scripts/trace.mjs --manual --seconds 20
 *   node scripts/trace.mjs --headless            # CI / no display
 *
 * Writes the raw trace next to the summary, so it can be dragged into the
 * DevTools Performance panel for anything this report does not cover.
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { requireProduction } from "./target.mjs";

const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const arg = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")
    ? process.argv[i + 1]
    : fallback;
};
const has = (flag) => process.argv.includes(flag);

// Default to the production port, not the dev one. A tool whose default target invents
// 200ms stalls is worse than no tool: see scripts/target.mjs.
const url = arg("--url", "http://localhost:3001/b/qnss8zkv#page=30");
const manual = has("--manual");
const seconds = Number(arg("--seconds", manual ? 12 : 4));
const outDir = arg("--out", join(process.cwd(), ".perf"));
await requireProduction(url, { allowDev: has("--allow-dev") });
const width = Number(arg("--width", 1440));
const height = Number(arg("--height", 900));

/**
 * Categories, kept tight.
 *
 * `disabled-by-default-devtools.timeline` is what carries Layout, Paint and
 * UpdateLayoutTree durations; without it the trace has frame markers and
 * nothing to attribute them to.
 */
const CATEGORIES = [
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "blink.user_timing",
  "v8.execute",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// — launch ———————————————————————————————————————————————

const port = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn(
  CHROME,
  [
    ...(has("--headless") ? ["--headless=new", "--disable-gpu"] : []),
    `--remote-debugging-port=${port}`,
    `--user-data-dir=/tmp/flipbook-trace-${port}`,
    `--window-size=${width},${height}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "about:blank",
  ],
  { stdio: "ignore" },
);

let target;
for (let i = 0; i < 80; i++) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    target = list.find((t) => t.type === "page");
    if (target) break;
  } catch {}
  await sleep(250);
}
if (!target) {
  chrome.kill();
  throw new Error("Chrome did not expose a debugging target");
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

let nextId = 0;
const pending = new Map();
const listeners = new Map();
ws.onmessage = ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.id !== undefined) {
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  } else if (listeners.has(msg.method)) {
    listeners.get(msg.method)(msg.params);
  }
};
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
const on = (method, fn) => listeners.set(method, fn);

// — load and settle ——————————————————————————————————————

await send("Page.enable");
await send("Runtime.enable");
await send("Page.navigate", { url });

process.stdout.write("waiting for the book");
let ready = false;
for (let i = 0; i < 60; i++) {
  await sleep(500);
  process.stdout.write(".");
  const r = await send("Runtime.evaluate", {
    expression: `!!document.querySelector('.fb-book__frame .fb-page.is-loaded')`,
    returnByValue: true,
  });
  if (r.result?.result?.value) { ready = true; break; }
}
console.log(ready ? " ready" : " timed out (tracing anyway)");

/**
 * Load timing, read before the trace starts.
 *
 * The number that matters is when the *first page image* begins downloading:
 * the browser cannot discover it until the manifest arrives, and the manifest
 * is behind the viewer bundle, which is behind hydration. Preload hints in the
 * server HTML are what collapse that chain, and this is how to tell whether
 * they are still doing their job.
 */
const load = (
  await send("Runtime.evaluate", {
    returnByValue: true,
    expression: `(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const res = performance.getEntriesByType('resource');
      const at = (m) => { const e = res.find(r => r.name.includes(m)); return e ? Math.round(e.startTime) : null; };
      const imgs = res.filter(r => /\\.(webp|jpe?g|png)(\\?|$)/.test(r.name));
      const fcp = performance.getEntriesByType('paint').find(p => p.name === 'first-contentful-paint');
      return {
        ttfb: Math.round(nav.responseStart),
        fcp: fcp ? Math.round(fcp.startTime) : null,
        viewerJs: at('flipbook.js'),
        manifest: at('manifest'),
        firstImage: imgs.length ? Math.round(Math.min(...imgs.map(i => i.startTime))) : null,
        imagesDone: imgs.length ? Math.round(Math.max(...imgs.map(i => i.responseEnd))) : null,
        images: imgs.length,
      };
    })()`,
  })
).result.result.value;

// Let first-load raster and image decodes drain, so they are not attributed to
// the turn.
await sleep(1200);

// — record ————————————————————————————————————————————————

await send("Tracing.start", {
  transferMode: "ReturnAsStream",
  traceConfig: { includedCategories: CATEGORIES, recordMode: "recordAsMuchAsPossible" },
});

const box = (
  await send("Runtime.evaluate", {
    // The paper, not the frame. A cover stands alone, so the sheet is half the
    // frame's width and a corner derived from the frame lands on bare desk —
    // which reported "0 frames in the turn" rather than admitting it had missed.
    expression: `(() => { const r = document.querySelector('.fb-sheet').getBoundingClientRect();
      return { l: r.left, r: r.right, t: r.top, b: r.bottom }; })()`,
    returnByValue: true,
  })
).result.result.value;

if (manual) {
  console.log(`recording ${seconds}s — drag a corner of the book now`);
  await sleep(seconds * 1000);
} else {
  // Grab just inside the bottom-right corner and pull to the spine, at roughly
  // the rate a hand moves.
  const from = { x: box.r - 18, y: box.b - 18 };
  const to = { x: (box.l + box.r) / 2 - 120, y: box.t + (box.b - box.t) * 0.35 };
  const mouse = (type, x, y) =>
    send("Input.dispatchMouseEvent", {
      type, x, y, button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1, pointerType: "mouse",
    });

  console.log("dragging a corner…");
  await mouse("mousePressed", from.x, from.y);
  const steps = 40;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await mouse("mouseMoved", from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
    await sleep(12);
  }
  await mouse("mouseReleased", to.x, to.y);
  // Let the release tween finish and settle.
  await sleep(seconds * 1000);
}

const chunks = [];
const done = new Promise((resolve) => on("Tracing.tracingComplete", resolve));
await send("Tracing.end");
const complete = await done;

if (complete.stream) {
  for (;;) {
    const r = await send("IO.read", { handle: complete.stream, size: 5_000_000 });
    chunks.push(r.result.data);
    if (r.result.eof) break;
  }
  await send("IO.close", { handle: complete.stream });
}

ws.close();
chrome.kill();

const raw = chunks.join("");
const parsed = JSON.parse(raw);
const events = Array.isArray(parsed) ? parsed : parsed.traceEvents;

mkdirSync(outDir, { recursive: true });
const tracePath = join(outDir, `trace-${Date.now()}.json`);
writeFileSync(tracePath, raw);

// — attribute —————————————————————————————————————————————

/** The renderer main thread, where layout, style and our JS all run. */
const mainThread = events.find(
  (e) => e.name === "thread_name" && e.args?.name === "CrRendererMain",
);
const isMain = (e) => e.pid === mainThread?.pid && e.tid === mainThread?.tid;

const complete_ = events
  .filter((e) => e.ph === "X" && typeof e.dur === "number" && isMain(e))
  .sort((a, b) => a.ts - b.ts || b.dur - a.dur);

/**
 * Frame cadence, measured where the user actually feels it: the rAF loop.
 *
 * Segmented into runs first. The recording brackets the turn with idle time on
 * both sides, and a page that is sitting still schedules no animation frames —
 * so measuring every interval in the trace reports the idle stretches as
 * "worst frame". A first pass here claimed a 917ms stall that had nothing on
 * the main thread at all. Only intervals inside a continuous animation count.
 */
const RUN_BREAK_MS = 200;
const frames = complete_.filter((e) => e.name === "FireAnimationFrame");
const runs = [];
for (const f of frames) {
  const run = runs.at(-1);
  if (run && (f.ts - run.at(-1).ts) / 1000 <= RUN_BREAK_MS) run.push(f);
  else runs.push([f]);
}
const animation = runs.sort((a, b) => b.length - a.length)[0] ?? [];
const gaps = animation.slice(1).map((f, i) => (f.ts - animation[i].ts) / 1000);
const stat = (xs, p) =>
  xs.length ? xs.slice().sort((a, b) => a - b)[Math.floor((xs.length - 1) * p)] : 0;

/**
 * Self time by event name.
 *
 * A trace nests: Layout sits inside FunctionCall sits inside a task. Summing
 * `dur` would count the same microsecond many times, so each event is charged
 * only for the time its children did not use.
 */
const stack = [];
const self = new Map();
for (const e of complete_) {
  while (stack.length && stack.at(-1).ts + stack.at(-1).dur <= e.ts) stack.pop();
  const parent = stack.at(-1);
  if (parent) parent.childTime = (parent.childTime ?? 0) + e.dur;
  stack.push(e);
}
for (const e of complete_) {
  const own = (e.dur - (e.childTime ?? 0)) / 1000;
  self.set(e.name, (self.get(e.name) ?? 0) + own);
}

/**
 * Layout forced from inside script — the classic cause of a heavy drag. A
 * Layout nested under a FunctionCall means something read a geometry property
 * after writing style, and the browser had to lay out immediately.
 */
let forced = 0;
const openScript = [];
for (const e of complete_) {
  while (openScript.length && openScript.at(-1).ts + openScript.at(-1).dur <= e.ts) {
    openScript.pop();
  }
  if (/^(Layout|UpdateLayoutTree)$/.test(e.name) && openScript.length) forced++;
  if (/^(FunctionCall|EvaluateScript|V8\.Execute)$/.test(e.name)) openScript.push(e);
}

const total = [...self.values()].reduce((a, b) => a + b, 0);
const row = (label, value, unit = "ms") =>
  `  ${label.padEnd(26)} ${String(value).padStart(8)} ${unit}`;

console.log(`\n── load ──`);
console.log(row("time to first byte", load.ttfb));
console.log(row("first contentful paint", load.fcp ?? "—"));
console.log(row("viewer bundle starts", load.viewerJs ?? "—"));
console.log(row("manifest starts", load.manifest ?? "—"));
console.log(row("first page image starts", load.firstImage ?? "—"));
console.log(row(`${load.images} images done by`, load.imagesDone ?? "—"));

console.log(`\n── frame cadence (${animation.length} frames in the turn, ${frames.length} recorded) ──`);
if (gaps.length) {
  console.log(row("median interval", stat(gaps, 0.5).toFixed(1)));
  console.log(row("p95 interval", stat(gaps, 0.95).toFixed(1)));
  console.log(row("worst interval", Math.max(...gaps).toFixed(1)));
  console.log(row("over 20ms", gaps.filter((g) => g > 20).length, `of ${gaps.length}`));
  console.log(row("our JS per frame (med)", stat(frames.map((f) => f.dur / 1000), 0.5).toFixed(2)));
} else {
  console.log("  no animation frames recorded — did the drag land on the book?");
}

console.log(`\n── main-thread self time (${total.toFixed(0)}ms total) ──`);
for (const [name, ms] of [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14)) {
  if (ms < 0.5) continue;
  console.log(row(name, ms.toFixed(1), `ms  ${((ms / total) * 100).toFixed(0)}%`));
}

console.log(`\n── flags ──`);
console.log(row("forced synchronous layout", forced, "occurrences"));
console.log(`\ntrace written to ${tracePath}`);
console.log("open chrome://tracing or the DevTools Performance panel and load it\n");
process.exit(0);
