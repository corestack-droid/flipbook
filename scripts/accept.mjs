/**
 * Smoothness acceptance run, against a production build.
 *
 *   npm run build
 *   PORT=3001 npm run start
 *   node scripts/accept.mjs --url http://localhost:3001/b/<id>
 *
 * The controller has unit coverage that is deterministic and fast, and it did not catch a
 * single one of the defects readers actually reported: a page landing 116px short, momentum
 * turning the page back, one flick turning two. Every one of those lived at the boundary
 * between the controller and a browser. This runs there.
 *
 * Each case drives a real gesture and reads the `?debug=perf` overlay the viewer already
 * maintains, which keeps one instrument rather than two that can disagree. Per turn it
 * records where the book ended up, the frame distribution, the landing cost, and — when a
 * frame was slow — what the browser attributed it to.
 *
 * Verdicts come from the agreed definition of done, and a failure exits non-zero so this
 * can gate a release rather than be read and forgotten.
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

const BOOK = arg("--url", "http://localhost:3001/b/3qfxjqy3");
const ONLY = arg("--only", null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await requireProduction(BOOK, { allowDev: has("--allow-dev") });

/* — the matrix ————————————————————————————————————————
 *
 * Deliberately not the full grid. Cases are here when this harness can actually create the
 * condition; anything it cannot is listed at the end as uncovered rather than approximated,
 * because a green row that did not test what it claims is worse than a missing one.
 */
const GESTURES = ["button", "drag", "flick", "riffle", "reverse"];
const CASES = [];
for (const dpr of [1, 2]) {
  for (const cache of ["warm", "cold"]) {
    for (const gesture of GESTURES) {
      CASES.push({ dpr, cache, gesture, page: 8, turns: gesture === "riffle" ? 6 : 3 });
    }
  }
  /*
   * Boundaries. Opening the cover and closing the back both slide the book sideways and
   * change which halves carry paper, which is the case that has always needed a turn to run
   * all the way to p = 1.
   *
   * `stays` marks the ones where the right answer is that nothing happens: pressing forward
   * on the last spread, or back on the cover. Without it the harness would report a correct
   * refusal as "the book never moved" — a false failure, and the kind that gets a real one
   * ignored later.
   */
  CASES.push({ dpr, cache: "warm", gesture: "button", page: 1, turns: 2, label: "open cover" });
  CASES.push({ dpr, cache: "warm", gesture: "back", page: 12, turns: 3, label: "backwards" });
  CASES.push({ dpr, cache: "warm", gesture: "button", page: 36, turns: 2, label: "past last page", stays: true });
  CASES.push({ dpr, cache: "warm", gesture: "back", page: 1, turns: 2, label: "back off the cover", stays: true });
}

/* — one browser per case ——————————————————————————————— */

/**
 * Fail a case rather than hang the run.
 *
 * The first version had no deadline anywhere, and one case that stopped making progress
 * held the whole matrix — three rows in three minutes, with the log untouched and a dozen
 * orphaned browsers. A harness that can stall is a harness nobody runs.
 */
function withDeadline(promise, ms, what) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} exceeded ${(ms / 1000).toFixed(0)}s`)), ms);
    }),
  ]);
}

/** Ports are claimed sequentially, not at random: two harnesses colliding is its own bug. */
let nextPort = 9300;

async function connect({ dpr, cache }) {
  const port = nextPort++;
  const chrome = spawn(
    CHROME,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=/tmp/accept-${port}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1360,900",
      "--window-position=20,20",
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
    throw new Error(`Chrome never opened a debuggable page on ${port}`);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  // Bounded, because this is where the run hung: a stale target left behind by a browser
  // that has already gone never fires `onopen`, and an unbounded await on it waits for ever.
  await withDeadline(
    new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("debugger socket refused"));
    }),
    15_000,
    "opening the debugger socket",
  ).catch((error) => {
    chrome.kill();
    throw error;
  });

  let id = 0;
  const pending = new Map();
  const attributions = [];
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      return;
    }
    if (message.method === "Runtime.consoleAPICalled") {
      const text = (message.params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
      if (text.includes("[flipbook]")) attributions.push(text.replace(/^\[flipbook\]\s*/, ""));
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
  // A cold cache is the state a first-time reader arrives in, and it is where image decode
  // and raster costs actually land.
  if (cache === "cold") await send("Network.setCacheDisabled", { cacheDisabled: true });
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1360,
    height: 860,
    deviceScaleFactor: dpr,
    mobile: false,
  });

  return {
    send,
    evaluate,
    attributions,
    close() {
      ws.close();
      chrome.kill();
    },
  };
}

/** The overlay, parsed. One instrument, read rather than reimplemented. */
const OVERLAY = `(() => {
  const rows = [...(document.querySelector('.fb-perf')?.children || [])].map(n => n.textContent);
  const head = rows[0] ?? '';
  const num = (re) => { const m = head.match(re); return m ? Number(m[1]) : null; };
  const phase = (name) => {
    const m = (rows[1] ?? '').match(new RegExp(name + ' ([\\\\d.]+)ms'));
    return m ? Number(m[1]) : null;
  };
  return {
    turn: num(/turn (\\d+)/),
    frames: num(/tween (\\d+) frames/),
    median: num(/med ([\\d.]+)ms/),
    p95: num(/p95 ([\\d.]+)ms/),
    worst: num(/worst ([\\d.]+)ms/),
    dropped: num(/(\\d+) dropped/),
    first: phase('first'),
    handoff: phase('handoff'),
    commit: phase('commit'),
    why: rows.find(r => /worst gap/.test(r)) ?? null,
  };
})()`;

const spread = (session) =>
  session.evaluate(
    `Number(((document.querySelector('.fb-pager')?.textContent || '').match(/(\\d+)/) || [])[1])`,
  );

/* — gestures ——————————————————————————————————————————— */

async function gesture(session, kind, box, dir = 1) {
  const { send } = session;
  if (kind === "button" || kind === "back") {
    const label = kind === "back" ? "prev" : "next";
    await session.evaluate(
      `[...document.querySelectorAll('button')].find(x => new RegExp('${label}','i').test(x.getAttribute('aria-label') || ''))?.click()`,
    );
    return;
  }
  if (kind === "drag" || kind === "reverse") {
    const forward = kind !== "reverse";
    const from = forward
      ? { x: box.left + box.w - 16, y: box.top + box.h - 16 }
      : { x: box.left + 16, y: box.top + box.h - 16 };
    const to = {
      x: forward ? Math.round(box.left + box.w * 0.42) : Math.round(box.left + box.w * 0.58),
      y: Math.round(box.top + box.h * 0.55),
    };
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", clickCount: 1 });
    for (let i = 1; i <= 18; i++) {
      await send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        button: "left",
        x: Math.round(from.x + (to.x - from.x) * (i / 18)),
        y: Math.round(from.y + (to.y - from.y) * (i / 18)),
      });
      await sleep(16);
    }
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left" });
    return;
  }
  // A trackpad flick, with the momentum tail that follows the fingers lifting: gaps widening
  // past the gesture's idle deadline, direction unchanged. This is the shape that turned two
  // pages at once, so it is the shape the harness sends.
  const centre = { x: box.left + Math.round(box.w / 2), y: box.top + Math.round(box.h / 2) };
  for (let i = 0; i < 8; i++) {
    await send("Input.dispatchMouseEvent", {
      type: "mouseWheel", ...centre, deltaX: dir * Math.round(60 * 0.85 ** i), deltaY: 0, pointerType: "mouse",
    });
    await sleep(14);
  }
  for (const [i, gap] of [16, 24, 40, 70, 130, 200].entries()) {
    await sleep(gap);
    await send("Input.dispatchMouseEvent", {
      type: "mouseWheel", ...centre, deltaX: dir * Math.max(1, Math.round(12 * 0.72 ** i)), deltaY: 0, pointerType: "mouse",
    });
  }
}

/* — a case ————————————————————————————————————————————— */

async function run(test) {
  const session = await connect(test);
  const name = `${test.label ?? test.gesture} · DPR${test.dpr} · ${test.cache}`;
  try {
    await session.send("Page.navigate", { url: `${BOOK}?debug=perf#page=${test.page}` });
    for (let i = 0; i < 50; i++) {
      await sleep(400);
      if (await session.evaluate(`!!document.querySelector('.fb-page.is-loaded')`)) break;
    }
    await sleep(2500);

    const box = await session.evaluate(`(() => {
      const r = document.querySelector('.fb-book__frame').getBoundingClientRect();
      return { left: Math.round(r.left), top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    })()`);
    if (!box) return { name, skipped: "no book rendered" };

    const pages = [await spread(session)];
    const turns = [];
    const dir = test.gesture === "back" || test.gesture === "reverse" ? -1 : 1;
    for (let n = 0; n < test.turns; n++) {
      await gesture(session, test.gesture, box, dir);
      // Long enough for the turn, its queued follower if any, and the landing.
      await sleep(test.gesture === "riffle" ? 2400 : 2000);
      turns.push(await session.evaluate(OVERLAY));
      pages.push(await spread(session));
    }

    return { name, test, pages, turns, attributions: session.attributions };
  } finally {
    session.close();
  }
}

/* — verdicts ——————————————————————————————————————————— */

/** The agreed definition of done, one rule per line. */
function judge(result) {
  const { test, pages, turns } = result;
  const failures = [];
  const measured = turns.filter((t) => t && t.frames);
  if (measured.length === 0) return ["no turn was measured"];

  const dir = test.gesture === "back" || test.gesture === "reverse" ? -1 : 1;
  const steps = pages.slice(1).map((p, i) => p - pages[i]);

  if (test.stays) {
    // A refusal at the boundary. Anything at all happening here is the failure.
    if (steps.some((s) => s !== 0)) {
      failures.push(`should have refused at the boundary, moved: ${pages.join(" → ")}`);
    }
    return failures;
  }

  if (steps.some((s) => s !== 0 && Math.sign(s) !== dir)) {
    failures.push(`page went the wrong way: ${pages.join(" → ")}`);
  }
  // One page per intentional gesture. A spread advances by two page numbers per leaf, and a
  // reading taken while a queued turn is still running legitimately shows no change yet.
  if (steps.some((s) => Math.abs(s) > 2)) {
    failures.push(`more than one leaf per gesture: ${pages.join(" → ")}`);
  }
  if (pages[pages.length - 1] === pages[0]) {
    failures.push(`the book never moved: stayed on ${pages[0]}`);
  }

  const worst = Math.max(...measured.map((t) => t.worst ?? 0));
  const median = Math.max(...measured.map((t) => t.median ?? 0));
  if (median > 17.5) failures.push(`median ${median}ms above one refresh interval`);
  if (worst > 50) {
    const explained = measured.some((t) => (t.worst ?? 0) > 50 && t.why);
    failures.push(`frame of ${worst}ms${explained ? " (attributed)" : " with no attribution"}`);
  }
  return failures;
}

/* — go ————————————————————————————————————————————————— */

const selected = ONLY ? CASES.filter((c) => `${c.label ?? c.gesture}`.includes(ONLY)) : CASES;
console.log(`\n  ${BOOK}\n  ${selected.length} cases, production build\n`);

const results = [];
for (const test of selected) {
  const name = `${test.label ?? test.gesture} · DPR${test.dpr} · ${test.cache}`;
  // A generous ceiling: the slowest legitimate case is six riffled turns on a cold cache.
  const budget = 40_000 + test.turns * 6_000;
  let result;
  try {
    result = await withDeadline(run(test), budget, name);
  } catch (error) {
    console.log(`  ✗ ${name.padEnd(30)} ${error.message}`);
    results.push({ name, failures: [error.message], turns: [], pages: [] });
    continue;
  }
  if (result.skipped) {
    console.log(`  ~ ${result.name.padEnd(30)} skipped: ${result.skipped}`);
    continue;
  }
  const failures = judge(result);
  results.push({ ...result, failures });
  const measured = result.turns.filter((t) => t && t.frames);
  const worst = Math.max(...measured.map((t) => t.worst ?? 0));
  const dropped = measured.reduce((a, t) => a + (t.dropped ?? 0), 0);
  const commit = Math.max(...measured.map((t) => t.commit ?? 0));
  const first = Math.max(...measured.map((t) => t.first ?? 0));
  console.log(
    `  ${failures.length ? "✗" : "✓"} ${result.name.padEnd(30)} ` +
      `pages ${String(result.pages[0]).padStart(2)}→${String(result.pages[result.pages.length - 1]).padEnd(2)} · ` +
      `worst ${worst.toFixed(1).padStart(6)}ms · dropped ${String(dropped).padStart(2)} · ` +
      `first ${first.toFixed(1).padStart(5)}ms · landing ${commit.toFixed(1).padStart(5)}ms`,
  );
  for (const failure of failures) console.log(`      ${failure}`);
  for (const turn of measured) if (turn.why) console.log(`      ${turn.why}`);
}

const failed = results.filter((r) => r.failures.length > 0);
console.log(`\n  ${results.length - failed.length}/${results.length} cases pass`);
console.log(
  `\n  not covered by this harness, and not approximated:\n` +
    `    · a 55+ page document — only a 37-page one is ingested locally\n` +
    `    · overlays on versus off — needs two variants of the same book\n` +
    `    · zoomed panning during a turn — the gesture composes with pan and needs its own harness\n` +
    `    · a real Retina panel — DPR 2 here is emulated, and GPU behaviour has differed before\n`,
);
process.exit(failed.length > 0 ? 1 : 0);
