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
// Parameterised so the same instrument can be pointed at another vendor's book and
// produce numbers on the same axes. Comparing our trace against a description of
// someone else's renderer is how architecture arguments go unresolved.
const sheet = arg("--selector", ".fb-sheet");
const readySelector = arg("--ready", ".fb-book__frame .fb-page.is-loaded");
const surfaceSelector = arg("--surface", ".fb-book");
const dragFrames = Number(arg("--frames", 30));
const cdpDrag = has("--cdp-drag");
/**
 * Device pixel ratio, forced.
 *
 * This machine is Retina, so every measurement taken here is a 2x measurement unless it is
 * asked otherwise — and the density variants exist precisely to make 1x and 2x behave
 * differently. Without this flag the 1x path could not be measured at all on the hardware
 * that happens to be to hand, which is how a variant gets shipped untested.
 */
const dpr = arg("--dpr", null);

/**
 * Categories, kept tight.
 *
 * `disabled-by-default-devtools.timeline` is what carries Layout, Paint and
 * UpdateLayoutTree durations; without it the trace has frame markers and
 * nothing to attribute them to.
 *
 * The three below the line buy the other half of the machine. Everything above
 * them happens on the renderer main thread, and this report used to filter to
 * that thread alone — so raster, tiling, draw and present were not merely
 * unattributed, they were invisible. A frame can be cheap on the main thread and
 * still miss its deadline in the GPU process, and a main-thread-only trace
 * reports that as silence. `cc,benchmark` carries commit and activation,
 * `viz,benchmark` carries draw, and `gpu` carries raster and present.
 */
const CATEGORIES = [
  "devtools.timeline",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "blink.user_timing",
  "v8.execute",
  "cc,benchmark",
  "viz,benchmark",
  "gpu",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// — launch ———————————————————————————————————————————————

const port = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn(
  CHROME,
  [
    ...(has("--headless") ? ["--headless=new", "--disable-gpu"] : []),
    ...(dpr ? [`--force-device-scale-factor=${dpr}`] : []),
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
    expression: `!!document.querySelector(${JSON.stringify(readySelector)})`,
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
    expression: `(() => { const r = document.querySelector(${JSON.stringify(sheet)}).getBoundingClientRect();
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
  // The press is always real: the controller calls `setPointerCapture` with the
  // event's own pointer id, and a synthetic id was never an active pointer, so an
  // entirely in-page drag throws NotFoundError before it starts.
  await mouse("mousePressed", from.x, from.y);

  if (cdpDrag) {
    const steps = 40;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      await mouse("mouseMoved", from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
      await sleep(12);
    }
  } else {
    /**
     * The moves are synthesised inside the page, one per animation frame.
     *
     * Dispatching them over CDP instead cannot measure cadence, and quietly looks
     * like it can. The fold renders when the pointer moves, so the browser presents
     * exactly one frame per move it receives — and a `--cdp-drag` run bears that
     * out precisely: 40 moves in, 40 presents out, none coalesced and none dropped.
     * What the intervals then record is the websocket round-trip of the harness,
     * which arrives every 20-30ms and irregularly. That reads as a 64ms dropped
     * frame and is nothing of the kind.
     *
     * One move per `requestAnimationFrame` is the real thing: input arriving at the
     * display's own rate, which is the only rate a hand can be compared against.
     */
    const result = await send("Runtime.evaluate", {
      awaitPromise: true,
      returnByValue: true,
      expression: `(() => new Promise((done) => {
        const surface = document.querySelector(${JSON.stringify(surfaceSelector)});
        if (!surface) return done({ error: "no surface" });
        const from = ${JSON.stringify(from)}, to = ${JSON.stringify(to)};
        const frames = ${dragFrames};
        let i = 0;
        performance.mark("fb-drag-start");
        const step = () => {
          const t = ++i / frames;
          const x = from.x + (to.x - from.x) * t;
          const y = from.y + (to.y - from.y) * t;
          surface.dispatchEvent(new PointerEvent("pointermove", {
            pointerId: 1, isPrimary: true, pointerType: "mouse",
            bubbles: true, cancelable: true, buttons: 1,
            clientX: x, clientY: y,
          }));
          if (i < frames) requestAnimationFrame(step);
          else { performance.mark("fb-drag-end"); done({ moves: i }); }
        };
        requestAnimationFrame(step);
      }))()`,
    });
    const value = result.result?.result?.value;
    if (value?.error) {
      console.log(`  in-page drag failed (${value.error}) — falling back to CDP moves`);
      for (let i = 1; i <= 40; i++) {
        const t = i / 40;
        await mouse("mouseMoved", from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
        await sleep(12);
      }
    }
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

// — the other threads ————————————————————————————————————
//
// Everything above is the renderer main thread. A turn is only smooth if a frame
// reaches the screen every 16.7ms, and the main thread is one of four places that
// can stop that happening.

const threadOf = new Map();
for (const e of events) {
  if (e.name === "thread_name") threadOf.set(`${e.pid}/${e.tid}`, e.args.name);
}
const named = (e) => threadOf.get(`${e.pid}/${e.tid}`) ?? "?";

/**
 * Presented frames — the only cadence the eye can see.
 *
 * Not rAF, which is where the JS runs, and not `BeginFrame`, which is where a frame
 * is *asked for*. A frame the compositor drew but never presented is a frame the user
 * did not get. On macOS the last step is `…OverlayMac::Present`; `DirectRenderer::
 * DrawFrame` is the portable stand-in one stage earlier.
 */
const presents = events
  .filter(
    (e) =>
      e.ph === "X" &&
      (e.name === "ImageTransportSurfaceOverlayMac::Present" ||
        (e.name === "DirectRenderer::DrawFrame" && named(e) === "VizCompositorThread")),
  )
  .sort((a, b) => a.ts - b.ts);
// Prefer Present when the platform emits it, so the two are never mixed into one series.
const presentName = presents.some((e) => e.name.includes("Present"))
  ? "ImageTransportSurfaceOverlayMac::Present"
  : "DirectRenderer::DrawFrame";
const shown = presents.filter((e) => e.name === presentName);

// Segmented for the same reason the rAF runs are: the recording brackets the turn with
// idle time, and a still page presents nothing. Measuring every interval in the trace
// reports the idle stretch as the worst frame.
const presentRuns = [];
for (const p of shown) {
  const run = presentRuns.at(-1);
  if (run && (p.ts - run.at(-1).ts) / 1000 <= RUN_BREAK_MS) run.push(p);
  else presentRuns.push([p]);
}
const turnFrames = presentRuns.sort((a, b) => b.length - a.length)[0] ?? [];
const presentGaps = turnFrames.slice(1).map((p, i) => (p.ts - turnFrames[i].ts) / 1000);
const window_ =
  turnFrames.length > 1
    ? { from: turnFrames[0].ts, to: turnFrames.at(-1).ts + (turnFrames.at(-1).dur ?? 0) }
    : null;

/**
 * Busy time per thread, inside the turn only.
 *
 * `RunTask` is the top-level task loop on every thread Chrome traces, so it does not
 * nest and the durations can simply be summed — no self-time bookkeeping needed. The
 * window keeps page-load raster and idle housekeeping out of the per-frame average,
 * which is the mistake that produced a phantom 917ms stall the first time round.
 */
const busy = new Map();
if (window_) {
  for (const e of events) {
    if (e.ph !== "X" || e.name !== "RunTask" || typeof e.dur !== "number") continue;
    if (e.ts < window_.from || e.ts > window_.to) continue;
    const thread = named(e);
    busy.set(thread, (busy.get(thread) ?? 0) + e.dur / 1000);
  }
}

/** Sum of one event name inside the turn window, with a count. */
const inTurn = (test) => {
  let n = 0;
  let ms = 0;
  if (!window_) return { n, ms };
  for (const e of events) {
    if (e.ph !== "X" || typeof e.dur !== "number") continue;
    if (e.ts < window_.from || e.ts > window_.to) continue;
    if (!test(e)) continue;
    n++;
    ms += e.dur / 1000;
  }
  return { n, ms };
};

const rasterTasks = inTurn((e) => e.name === "RasterTask");
// GPU-side rasterisation: the renderer serialises paint ops, the GPU process executes
// them. Charging only the renderer's side understates it by an order of magnitude.
const gpuRaster = inTurn((e) => /^RasterDecoderImpl::Do(Begin|End)?RasterCHROMIUM$/.test(e.name));
const decodes = inTurn((e) => e.name === "ImageDecodeTask");
const draws = inTurn((e) => e.name === "DirectRenderer::DrawFrame");
const paints = inTurn((e) => e.name === "Paint" && named(e) === "CrRendererMain");

/**
 * Pointer to pixels.
 *
 * The number the analysis asked for, and the one neither the rAF cadence nor the frame
 * durations contain: how long after the hand moves does the screen change. A renderer
 * can hold every frame under budget and still feel late if the first one arrives a
 * whole extra frame after the gesture starts.
 */
const dispatches = events
  .filter((e) => e.ph === "X" && e.name === "EventDispatch" && named(e) === "CrRendererMain")
  .sort((a, b) => a.ts - b.ts);
const latencyFor = (types) => {
  const trigger = dispatches.find((e) => types.includes(e.args?.data?.type));
  if (!trigger) return null;
  const next = shown.find((p) => p.ts >= trigger.ts + (trigger.dur ?? 0));
  return next ? (next.ts - trigger.ts) / 1000 : null;
};
/**
 * Phases, kept apart.
 *
 * A drag and its release tween are different regimes — one is paced by the hand, the
 * other by the clock — and a single p95 across both describes neither. Averaging them
 * is what turned a harness round-trip into a "64ms dropped frame".
 */
const at = (types) => dispatches.find((e) => types.includes(e.args?.data?.type))?.ts ?? null;
const releasedAt = at(["pointerup", "mouseup"]);
const phaseOf = (ts) => (releasedAt === null || ts < releasedAt ? "drag" : "settle");
const phases = new Map([
  ["drag", []],
  ["settle", []],
]);
for (let i = 1; i < turnFrames.length; i++) {
  phases.get(phaseOf(turnFrames[i].ts)).push((turnFrames[i].ts - turnFrames[i - 1].ts) / 1000);
}

/**
 * Image decodes, split by when they happen.
 *
 * The distinction is the whole point of the metric. A decode inside the moving fold is a
 * frame waiting on pixels that should already have existed; a decode after the sheet has
 * landed is the prefetch doing its job for a gesture that has not happened yet, on a worker
 * thread, off the critical path. Counting them together says "six decodes in the turn" and
 * means nothing — an earlier reading of exactly that number was all prefetch.
 *
 * The turn ends at the last animation frame of the tween, not at the last presented frame:
 * the book keeps presenting for a few hundred milliseconds afterwards while the progress
 * rail finishes its own transition.
 */
const tweenEnd = animation.length ? animation.at(-1).ts : null;
const pressedAt = at(["pointerdown", "mousedown"]);
const decodePhase = { drag: [], tween: [], after: [] };
for (const e of events) {
  if (e.ph !== "X" || e.name !== "ImageDecodeTask" || typeof e.dur !== "number") continue;
  if (pressedAt === null || e.ts < pressedAt) continue;
  const bucket =
    releasedAt !== null && e.ts < releasedAt
      ? "drag"
      : tweenEnd !== null && e.ts <= tweenEnd
        ? "tween"
        : "after";
  decodePhase[bucket].push(e.dur / 1000);
}

const grabLatency = latencyFor(["pointerdown", "mousedown"]);
const moveLatency = (() => {
  const down = dispatches.findIndex((e) =>
    ["pointerdown", "mousedown"].includes(e.args?.data?.type),
  );
  if (down < 0) return null;
  const move = dispatches
    .slice(down + 1)
    .find((e) => ["pointermove", "mousemove"].includes(e.args?.data?.type));
  if (!move) return null;
  const next = shown.find((p) => p.ts >= move.ts + (move.dur ?? 0));
  return next ? (next.ts - move.ts) / 1000 : null;
})();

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

console.log(
  `\n── presented frames (${turnFrames.length} in the turn, ${shown.length} recorded) ──`,
);
if (presentGaps.length) {
  const span = (window_.to - window_.from) / 1000;
  for (const [name, gaps] of phases) {
    if (!gaps.length) continue;
    console.log(
      row(
        `${name} (${gaps.length})`,
        `med ${stat(gaps, 0.5).toFixed(1)}  worst ${Math.max(...gaps).toFixed(1)}  over 20ms ${gaps.filter((g) => g > 20).length}`,
        "",
      ),
    );
  }
  console.log(row("turn duration", span.toFixed(0)));
  console.log(row("grab to first pixels", grabLatency === null ? "—" : grabLatency.toFixed(1)));
  console.log(row("move to next pixels", moveLatency === null ? "—" : moveLatency.toFixed(1)));

  // Per presented frame, so the four threads can be compared against one 16.7ms budget
  // rather than against each other's totals.
  const per = (ms) => (ms / turnFrames.length).toFixed(2);
  const tally = (...names) =>
    names.reduce((sum, n) => sum + (busy.get(n) ?? 0), 0);
  const workers = [...busy.keys()].filter((t) => /TileWorker|ThreadPoolForeground/.test(t));
  const threads = [
    ["renderer main", tally("CrRendererMain")],
    ["compositor", tally("Compositor")],
    ["raster workers", tally(...workers)],
    ["viz compositor", tally("VizCompositorThread")],
    ["gpu process", tally("CrGpuMain")],
  ];
  console.log(`\n── busy per presented frame (of a 16.7ms budget) ──`);
  for (const [label, ms] of threads) console.log(row(label, per(ms)));
  console.log(
    row("── all threads", per(threads.reduce((a, [, ms]) => a + ms, 0))),
  );

  console.log(`\n── paint and raster in the turn ──`);
  console.log(row("main-thread Paint", paints.ms.toFixed(1), `ms  ${(paints.n / turnFrames.length).toFixed(1)}/frame`));
  console.log(row("raster tasks", rasterTasks.ms.toFixed(1), `ms  ${(rasterTasks.n / turnFrames.length).toFixed(1)}/frame`));
  console.log(row("gpu rasterisation", gpuRaster.ms.toFixed(1), `ms  ${per(gpuRaster.ms)}ms/frame`));
  console.log(row("compositor draw", draws.ms.toFixed(1), `ms  ${per(draws.ms)}ms/frame`));
  const decodeRow = (name) => {
    const xs = decodePhase[name];
    const sum = xs.reduce((a, b) => a + b, 0);
    return `${String(xs.length).padStart(2)} tasks ${sum.toFixed(1)}ms`;
  };
  console.log(row("decodes · in drag", decodeRow("drag"), ""));
  console.log(row("decodes · in tween", decodeRow("tween"), ""));
  console.log(row("decodes · after landing", decodeRow("after"), ""));
} else {
  console.log("  no presented frames in a run — did the drag land on the book?");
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
