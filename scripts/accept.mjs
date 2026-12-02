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

const BOOK = arg("--url", "http://localhost:3001/b/qnss8zkv");
const ONLY = arg("--only", null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/*
 * What a failure is allowed to be, and why there are two answers.
 *
 * Behaviour is deterministic. Whether a swipe turned one leaf or two, whether the last
 * spread refused to advance, whether a magnified drag panned instead of turning — none of
 * that depends on how fast the machine is, and all of it should stop a release anywhere.
 *
 * Frame times are not. A shared CI runner is virtualised, usually has no GPU, and runs
 * whatever else the queue gave it; headless Chrome caps its own frame rate. Gating a
 * release on a 50ms budget measured there produces a check that fails for reasons nobody
 * can act on, and a flaky gate is worse than no gate because people learn to re-run it. The
 * whole dev-server episode was one long lesson in measuring smoothness on the wrong target.
 *
 * So `--gate=behaviour` judges only what is deterministic and still prints every timing;
 * `--gate=all` adds the timing budget and is meant for a real machine before a release.
 * Headless forces behaviour, because its frame times describe a frame-rate cap.
 */
/*
 * `--native`: no device-metrics override at all.
 *
 * Every run before this one set `deviceScaleFactor` explicitly, and the reports said DPR 2
 * was "emulated" and that a real panel still had to be checked. Half true and misleadingly
 * put: the override changes the raster scale the page is told to use, but the window was
 * always on this machine's actual display with its actual GPU. On a Retina panel — this one
 * reports 2560x1664 and `devicePixelRatio` 2 with nothing overridden — leaving the override
 * off *is* the physical-device run, and there was no reason to ask someone else to do it.
 *
 * In this mode the DPR axis collapses: each logical case runs once, at whatever the display
 * really is, and the header says which.
 */
const NATIVE = has("--native");
const HEADLESS = has("--headless");
const GATE = HEADLESS ? "behaviour" : arg("--gate", process.env.CI ? "behaviour" : "all");
if (!["behaviour", "all"].includes(GATE)) {
  console.error(`  --gate must be "behaviour" or "all"`);
  process.exit(1);
}

/*
 * Fixtures for the cases the main document cannot express, created by
 * `scripts/fixture-pdf.mjs` and registered under the `accepttest001` workspace. Overridable
 * so this runs somewhere else, and skipped with a note rather than failing if absent — a
 * missing fixture is a setup gap, and reporting it as a defect would be a lie.
 */
const LONG = arg("--long", "qnss8zkv"); //  60 pages, no overlays
const OVERLAID = arg("--overlaid", "ovl60fix1"); //  the same 60 pages, with overlays
/*
 * 12 pages with a photograph's worth of detail in them.
 *
 * The other two fixtures are flat colour, and flat colour is nearly free to decode — which
 * is why a green run here said nothing at all about image decoding for as long as it has
 * existed. This one averages 84.6KB a page against the long fixture's 19.6KB, so a cold
 * turn on it actually pays for the pixels it shows.
 *
 * See `node scripts/fixture-pdf.mjs 12 <out> --dense`; the slug is whatever the ingest run
 * printed, as with the two above.
 */
const DENSE = arg("--dense", "55jxq79p");

const origin = new URL(BOOK).origin;
const bookUrl = (slug) => (slug ? `${origin}/b/${slug}` : BOOK);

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
  /*
   * `"last"`, not a number. This case read `page: 36` because the document it was written
   * against had 37 pages; pointing the harness at a 60-page fixture left it pressing forward
   * in the middle of the book and calling a correct turn a failure. The page is resolved from
   * the book's own manifest at run time, so the case means what its label says for any
   * document.
   */
  CASES.push({ dpr, cache: "warm", gesture: "button", page: "last", turns: 2, label: "past last page", stays: true });
  CASES.push({ dpr, cache: "warm", gesture: "back", page: 1, turns: 2, label: "back off the cover", stays: true });

  /*
   * A long document. Several things scale with page count and had no coverage while the
   * longest document to hand was 37 pages: the page-depth strip's width and its cap, the
   * built-page pool evicting at 24 entries, and warming across a book deep enough that
   * neither end is nearby. Deep in the middle is the interesting place, so these start
   * there rather than at the front.
   */
  CASES.push({ dpr, cache: "warm", gesture: "button", page: 30, turns: 3, book: LONG, label: "long, mid-book" });
  CASES.push({ dpr, cache: "warm", gesture: "riffle", page: 30, turns: 6, book: LONG, label: "long, riffled" });
  CASES.push({ dpr, cache: "cold", gesture: "drag", page: 44, turns: 3, book: LONG, label: "long, deep + cold" });
  CASES.push({ dpr, cache: "warm", gesture: "back", page: 58, turns: 3, book: LONG, label: "long, near the end" });

  /*
   * A document with real ink in it, on a cold cache.
   *
   * The two above scale page *count*; neither scales what a page costs to fetch, decode and
   * raster, and that gap is what let a 22-27ms decode sit inside every turn without a single
   * check going red. Cold on purpose: a warm cache has the bytes and the decode already, so
   * a warm dense case measures roughly what a warm flat one does.
   *
   * Both directions, because a backward turn reveals pages the reader has not seen either.
   */
  CASES.push({ dpr, cache: "cold", gesture: "drag", page: 5, turns: 3, book: DENSE, label: "dense + cold, dragged" });
  CASES.push({ dpr, cache: "cold", gesture: "button", page: 5, turns: 3, book: DENSE, label: "dense + cold, buttons" });
  CASES.push({ dpr, cache: "cold", gesture: "back", page: 9, turns: 2, book: DENSE, label: "dense + cold, backwards" });

  /*
   * Overlays. The same sixty pages with an embed, an image, and two links across the early
   * spreads, so a turn has to carry an iframe and a hotspot layer rather than just a
   * picture. Paired with the identical document without them — same gestures, same pages —
   * so a difference in the numbers is attributable to the overlays and not to the artwork.
   */
  CASES.push({ dpr, cache: "warm", gesture: "button", page: 2, turns: 4, book: OVERLAID, label: "overlays on" });
  CASES.push({ dpr, cache: "warm", gesture: "button", page: 2, turns: 4, book: LONG, label: "overlays off" });
  CASES.push({ dpr, cache: "warm", gesture: "drag", page: 3, turns: 2, book: OVERLAID, label: "overlays, dragged" });

  /*
   * Zoom. Magnified, a press has to pan rather than turn — the two gestures share the
   * paper, and getting that wrong means a reader trying to look closer flips the page
   * instead. The buttons must still work while magnified, and dragging must turn again once
   * the book is back to fit.
   */
  CASES.push({ dpr, cache: "warm", gesture: "zoom-pan", page: 8, turns: 1, label: "zoomed: drag pans" });
  CASES.push({ dpr, cache: "warm", gesture: "zoom-button", page: 8, turns: 2, label: "zoomed: buttons turn" });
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
      // Headless is for CI, where there is no display to put a window on. Its frame times
      // are not this product's frame times, which is why it forces behaviour-only gating.
      ...(HEADLESS ? ["--headless=new", "--hide-scrollbars", "--use-gl=angle"] : []),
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
  if (!NATIVE) {
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1360,
      height: 860,
      deviceScaleFactor: dpr,
      mobile: false,
    });
  }

  return {
    send,
    evaluate,
    attributions,
    /**
     * Wait for the browser to actually be gone.
     *
     * `kill()` only asks. Chrome and its helpers take a moment, and a run that starts the
     * next case immediately ends up measuring the fold against the previous browser's
     * shutdown — which is not a property of this product. Two cases in the first full run
     * reported 131ms and 162ms main-thread tasks that a single-browser harness could not
     * reproduce at all, six turns in a row.
     */
    async close() {
      ws.close();
      chrome.kill();
      await Promise.race([
        new Promise((resolve) => chrome.once("exit", resolve)),
        sleep(5000).then(() => chrome.kill("SIGKILL")),
      ]);
      // Helpers outlive the parent briefly; give the machine a beat before the next case.
      await sleep(1200);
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

/**
 * Which page the book is on, from the hash the viewer maintains.
 *
 * Not from the pager's text. That reads as prose — "pp. 08–09", and on the cover it has no
 * page number in it at all — so parsing it reported `undefined` for every cover case and
 * then judged the resulting `undefined → 4` as the page going the wrong way. The hash is
 * the viewer's own published position, updated in `#onFlip`, and it is a number.
 */
const spread = (session) =>
  session.evaluate(`Number((location.hash.match(/page=(\\d+)/) || [])[1] ?? NaN)`);

/* — gestures ——————————————————————————————————————————— */

/**
 * The element that actually scrolls, found by behaviour rather than by name.
 *
 * A list of candidate selectors picked `.fb-book` because it appeared first, and `.fb-book`
 * has `overflow: visible` — its `scrollLeft` never moves however hard the book is panned. So
 * the harness reported that panning was broken when what was broken was the harness. Asking
 * which element overflows *and* is scrollable cannot pick the wrong one.
 */
const SCROLLER = `(() => {
  const scrollable = [...document.querySelectorAll('.fb-stage, .fb-book, .fb-book__frame, main, body')]
    .filter((el) => {
      const style = getComputedStyle(el);
      return /(auto|scroll)/.test(style.overflowX) && el.scrollWidth > el.clientWidth + 4;
    });
  return scrollable[0] ?? null;
})`;

/** Magnify by one step, using the control a reader would use. */
async function zoomIn(session) {
  await session.evaluate(`document.querySelector('[data-zoom]')?.click()`);
  await sleep(700);
  return session.evaluate(`(() => {
    const scroller = ${SCROLLER}();
    const frame = document.querySelector('.fb-book__frame');
    return {
      width: frame ? Math.round(frame.getBoundingClientRect().width) : null,
      scrollWidth: scroller?.scrollWidth ?? null,
      clientWidth: scroller?.clientWidth ?? null,
      scrollLeft: scroller?.scrollLeft ?? null,
      scroller: scroller ? String(scroller.className || scroller.tagName) : null,
    };
  })()`);
}

async function gesture(session, kind, box, dir = 1) {
  const { send } = session;

  /*
   * Magnified, a drag across the paper must scroll the book and must not turn the page.
   * Both gestures start with a press on the same pixels, so which one wins is a decision
   * the viewer makes and worth asserting rather than assuming — a reader who pinches to
   * read the small print and gets a page turn has lost their place.
   */
  if (kind === "zoom-pan" || kind === "zoom-button") {
    const before = await zoomIn(session);
    if (!before || before.scrollWidth === null) return { zoom: "no scroller found" };

    if (kind === "zoom-button") {
      await session.evaluate(
        `[...document.querySelectorAll('button')].find(x => /next/i.test(x.getAttribute('aria-label') || ''))?.click()`,
      );
      return { zoom: "button", before };
    }

    /*
     * A press on plain paper, chosen rather than assumed.
     *
     * Link hotspots stop propagation on pointerdown, deliberately, so that pressing a link
     * does not start a page turn — which also means it does not start a pan. A press at a
     * fixed fraction of the page landed on a link in a magazine full of them, and the
     * harness reported that panning was broken. Candidates are tried until one is over
     * paper, and the point used is recorded so a failure can be read.
     */
    const from = await session.evaluate(`(() => {
      const frame = document.querySelector('.fb-book__frame');
      const r = frame.getBoundingClientRect();
      const inView = (x) => x > 60 && x < innerWidth - 60;
      for (const fx of [0.5, 0.42, 0.58, 0.35, 0.65, 0.3, 0.7]) {
        for (const fy of [0.5, 0.38, 0.62, 0.28]) {
          const x = Math.round(r.left + r.width * fx);
          const y = Math.round(r.top + r.height * fy);
          if (!inView(x)) continue;
          const el = document.elementFromPoint(x, y);
          if (!el) continue;
          // Anything that swallows the press: links, overlay media, the chrome.
          if (el.closest('.fb-link, .fb-overlay, a, button, iframe, video, nav, .fb-pager')) continue;
          if (!el.closest('.fb-book')) continue;
          return { x, y, over: String(el.className || el.tagName).slice(0, 30) };
        }
      }
      return null;
    })()`);
    if (!from) return { zoom: "no plain paper to press on", before };
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 14; i++) {
      await send("Input.dispatchMouseEvent", {
        type: "mouseMoved", button: "left", buttons: 1, x: from.x - i * 12, y: from.y,
      });
      await sleep(16);
    }
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: from.x - 168, y: from.y, button: "left", buttons: 0 });
    await sleep(500);
    const after = await session.evaluate(`(() => {
      const scroller = ${SCROLLER}();
      return { scrollLeft: scroller?.scrollLeft ?? null };
    })()`);
    return { zoom: "pan", before, after, from };
  }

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
  const name = `${test.label ?? test.gesture} · ${NATIVE ? "native" : "DPR" + test.dpr} · ${test.cache}`;
  try {
    const page =
      test.page === "last" ? (pageCounts.get(test.book ?? null) ?? 1) : test.page;
    await session.send("Page.navigate", {
      url: `${bookUrl(test.book)}?debug=perf#page=${page}`,
    });
    // An occluded window is throttled, and a throttled window renders nothing. The first
    // case of a run measured a 3.7-second "frame" with no main-thread work in it, which is
    // what a tab that is not being composited looks like from the inside.
    await session.send("Page.bringToFront").catch(() => {});
    /*
     * Wait for what the gesture needs, not for a page image.
     *
     * `.fb-page.is-loaded` says a picture arrived; it says nothing about the chrome being
     * wired. Clicking a control that is not there yet does nothing, and "nothing happened"
     * then gets reported against the fold.
     */
    for (let i = 0; i < 60; i++) {
      await sleep(400);
      const ready = await session.evaluate(`(() => {
        const paper = document.querySelector('.fb-page.is-loaded');
        const frame = document.querySelector('.fb-book__frame');
        const next = [...document.querySelectorAll('button')].some((b) =>
          /next|prev/i.test(b.getAttribute('aria-label') || ''));
        const sized = frame && frame.getBoundingClientRect().width > 200;
        return Boolean(paper && sized && next);
      })()`);
      if (ready) break;
    }
    await sleep(2500);

    const box = await session.evaluate(`(() => {
      const r = document.querySelector('.fb-book__frame').getBoundingClientRect();
      return { left: Math.round(r.left), top: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    })()`);
    if (!box) return { name, skipped: "no book rendered" };

    const pages = [await spread(session)];
    const turns = [];
    const notes = [];
    const dir = test.gesture === "back" || test.gesture === "reverse" ? -1 : 1;
    /*
     * Whether the tab was actually being rendered while each turn ran.
     *
     * A hidden or occluded tab is throttled, and frame times from one mean nothing —
     * neither good nor bad. Recorded per turn so a case measured in that state can be
     * reported as unmeasurable rather than being passed or failed on numbers that describe
     * the window manager.
     */
    const VISIBLE = `({ state: document.visibilityState, focused: document.hasFocus() })`;
    let rendered = true;
    for (let n = 0; n < test.turns; n++) {
      const note = await gesture(session, test.gesture, box, dir);
      if (note) notes.push(note);
      // Long enough for the turn, its queued follower if any, and the landing.
      await sleep(test.gesture === "riffle" ? 2400 : 2000);
      const seen = await session.evaluate(VISIBLE);
      if (seen?.state !== "visible") rendered = false;
      turns.push(await session.evaluate(OVERLAY));
      pages.push(await spread(session));
    }

    return { name, test, pages, turns, notes, rendered, attributions: session.attributions };
  } finally {
    await session.close();
  }
}

/* — verdicts ——————————————————————————————————————————— */

/** The agreed definition of done, one rule per line. */
/** A wheel gesture, which can finish its turn under the fingers with nothing left to animate. */
function underTheHand(test) {
  return test.gesture === "flick" || test.gesture === "riffle";
}

function judge(result) {
  const { test, pages, turns } = result;
  const failures = [];
  const measured = turns.filter((t) => t && t.frames);
  const dir = test.gesture === "back" || test.gesture === "reverse" ? -1 : 1;
  const steps = pages.slice(1).map((p, i) => p - pages[i]);

  /*
   * Zoom is judged on which gesture won, not on frame times.
   *
   * A magnified drag must scroll and must not turn; the buttons must still turn. Both are
   * "did the right thing happen", and a smooth animation of the wrong thing is not a pass.
   */
  if (test.gesture === "zoom-pan" || test.gesture === "zoom-button") {
    const note = (result.notes ?? [])[0];
    if (!note || note.zoom === "no scroller found") {
      return ["could not magnify the book — no scroller to pan"];
    }
    if (note.zoom === "no plain paper to press on") {
      return ["every candidate press point was over a link or an overlay"];
    }
    if (note.before.scrollWidth <= note.before.clientWidth) {
      failures.push(
        `magnifying did not make the book wider than its frame ` +
          `(${note.before.scrollWidth} vs ${note.before.clientWidth}) — nothing to pan, so the test proves nothing`,
      );
    }
    if (test.gesture === "zoom-pan") {
      if (steps.some((s) => s !== 0)) {
        failures.push(`a magnified drag turned the page: ${pages.join(" → ")}`);
      }
      const moved = (note.after?.scrollLeft ?? 0) - (note.before.scrollLeft ?? 0);
      if (Math.abs(moved) < 20) failures.push(`the drag did not pan (scrollLeft moved ${moved})`);
    } else if (!steps.some((s) => s === dir * 2)) {
      failures.push(`the buttons did not turn a page while magnified: ${pages.join(" → ")}`);
    }
    /*
     * A panned drag is finished here: producing no turn is the whole point, so there is
     * nothing to time. A magnified *button* turn falls through to the timing rules, because
     * returning for both meant a magnified turn was never judged on frame times — a native
     * run duly printed `zoomed: buttons turn ... worst 177.1ms` with a tick beside it.
     * Magnified is the most expensive state the renderer has, so it is the last case that
     * should be exempt.
     */
    if (test.gesture === "zoom-pan") return failures;
  }


  /*
   * Boundary refusals are judged first, before anything asks how the turn went.
   *
   * There was no turn, and that is the pass condition — pressing forward on the last spread
   * must do nothing. Checked after the "no turn was measured" guard, as it was, a correct
   * refusal came out as a failure with `-Infinity` frame times, which is both wrong and the
   * kind of noise that trains people to skim past real failures.
   */
  if (test.stays) {
    if (steps.some((s) => s !== 0)) {
      failures.push(`should have refused at the boundary, moved: ${pages.join(" → ")}`);
    }
    if (measured.length > 0) {
      failures.push(`a turn was animated at the boundary: ${measured.length} turn(s)`);
    }
    return failures;
  }

  /*
   * A trackpad swipe can carry the page all the way over under the fingers. Then there is no
   * settle tween, and the monitor — which times tweens, not hands — has nothing to measure; the
   * page checks below still apply in full. Measured on the DPR 1 cases, where the harness's flick
   * arrives at its full size (deltas are scaled down under an emulated DPR 2): 291px of swipe over
   * a 312px span reaches p = 1 by hand. Until 2026-12-02 those cases did report a timing, and it
   * was a defect's: the momentum tail lifted the next page again just after the commit and let it
   * fall back over most of a second — the flash a reader saw after every trackpad turn — and that
   * spring-back was the "turn" being timed. `WHEEL_DEADZONE` removed the twitch, and with it the
   * only frames these cases had.
   */
  if (measured.length === 0 && !underTheHand(test)) return ["no turn was measured"];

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

  // Timing is judged only when asked. See the note on `GATE`.
  if (GATE === "all") {
    const worst = Math.max(...measured.map((t) => t.worst ?? 0));
    const median = Math.max(...measured.map((t) => t.median ?? 0));
    if (median > 17.5) failures.push(`median ${median}ms above one refresh interval`);
    if (worst > 50) {
      const explained = measured.some((t) => (t.worst ?? 0) > 50 && t.why);
      failures.push(`frame of ${worst}ms${explained ? " (attributed)" : " with no attribution"}`);
    }
  }
  return failures;
}

/* — go ————————————————————————————————————————————————— */

/*
 * Drop cases whose fixture is not registered, with a note.
 *
 * A missing fixture is a setup gap, not a defect, and the two must not be dressed the same:
 * reporting "the long-document case failed" when the long document was never ingested sends
 * someone to read the renderer. `scripts/fixture-pdf.mjs` builds them.
 */
const present = new Map();
const pageCounts = new Map();
for (const slug of new Set([null, ...CASES.map((c) => c.book)])) {
  const url = slug
    ? `${origin}/assets/books/${slug}/manifest.json`
    : `${origin}/assets/books/${new URL(BOOK).pathname.split("/").pop()}/manifest.json`;
  const response = await fetch(url).catch(() => null);
  if (slug) present.set(slug, Boolean(response?.ok));
  if (response?.ok) {
    const manifest = await response.json().catch(() => null);
    if (manifest?.pageCount) pageCounts.set(slug, manifest.pageCount);
  }
}
const missing = [...present.entries()].filter(([, ok]) => !ok).map(([slug]) => slug);

let selected = (ONLY ? CASES.filter((c) => `${c.label ?? c.gesture}`.includes(ONLY)) : CASES).filter(
  (c) => !c.book || present.get(c.book),
);
if (NATIVE) {
  // The DPR axis is meaningless when nothing is overridden: both halves of the matrix would
  // run at the display's own scale and two identical rows would imply coverage of two things.
  const seen = new Set();
  selected = selected.filter((c) => {
    const key = `${c.label ?? c.gesture}|${c.cache}|${c.page}|${c.book ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
let nativeDpr = null;
if (NATIVE) {
  const probe = await connect({ dpr: 0, cache: "warm" });
  await probe.send("Page.navigate", { url: BOOK });
  await sleep(1500);
  nativeDpr = await probe.evaluate(
    `({ dpr: devicePixelRatio, screen: screen.width + 'x' + screen.height })`,
  );
  await probe.close();
}

console.log(
  `\n  ${BOOK}\n  ${selected.length} cases, production build` +
    `${HEADLESS ? ", headless" : ""}` +
    `${NATIVE ? `, native display (devicePixelRatio ${nativeDpr?.dpr}, screen ${nativeDpr?.screen})` : ""}\n` +
    `  gating ${GATE === "all" ? "behaviour and frame times" : "behaviour only — frame times reported, not judged"}` +
    `${HEADLESS && GATE === "behaviour" ? " (headless caps the frame rate)" : ""}\n`,
);

const results = [];
const unmeasurable = [];
for (const test of selected) {
  const name = `${test.label ?? test.gesture} · ${NATIVE ? "native" : "DPR" + test.dpr} · ${test.cache}`;
  // A generous ceiling: the slowest legitimate case is six riffled turns on a cold cache,
  // where the load alone can take twenty seconds. One case timed out at 58s having done
  // nothing wrong, which is a harness that cries wolf.
  const budget = 60_000 + test.turns * 9_000;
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
  /*
   * Not a pass and not a failure.
   *
   * A tab that was not visible was not being composited, so its frame times describe the
   * window manager rather than this product. Counting them as a failure invents defects;
   * counting them as a pass hides real ones. The honest third state is that the case did not
   * run, and it says so loudly enough to be re-run.
   */
  if (result.rendered === false) {
    console.log(`  ~ ${result.name.padEnd(30)} unmeasurable: the tab was not visible while turning`);
    unmeasurable.push(result.name);
    continue;
  }
  const failures = judge(result);
  results.push({ ...result, failures });
  const measured = result.turns.filter((t) => t && t.frames);
  // A boundary case has no turns to take a maximum over, and `Math.max()` of nothing is
  // -Infinity. Printed raw, a correct refusal read as `-Infinityms` across four columns,
  // which looks exactly like a broken measurement.
  const peak = (pick) => (measured.length === 0 ? null : Math.max(...measured.map((t) => pick(t) ?? 0)));
  const ms = (v) => (v === null ? "     —" : `${v.toFixed(1).padStart(6)}`);
  const dropped = measured.reduce((a, t) => a + (t.dropped ?? 0), 0);
  console.log(
    `  ${failures.length ? "✗" : "✓"} ${result.name.padEnd(30)} ` +
      `pages ${String(result.pages[0]).padStart(2)}→${String(result.pages[result.pages.length - 1]).padEnd(2)} · ` +
      `worst ${ms(peak((t) => t.worst))}ms · dropped ${String(dropped).padStart(2)} · ` +
      `first ${ms(peak((t) => t.first))}ms · landing ${ms(peak((t) => t.commit))}ms` +
      // Several cases are meant to produce no turn at all — a boundary refusal, or a
      // magnified drag that pans. Saying "boundary" for both was wrong for one of them.
      (measured.length === 0
        ? underTheHand(result.test)
          ? "   (turned under the fingers — no tween to time)"
          : "   (no turn, as intended)"
        : ""),
  );
  for (const failure of failures) console.log(`      ${failure}`);
  for (const turn of measured) if (turn.why) console.log(`      ${turn.why}`);
}

const failed = results.filter((r) => r.failures.length > 0);
console.log(`\n  ${results.length - failed.length}/${results.length} cases pass`);
if (unmeasurable.length > 0) {
  console.log(
    `  ${unmeasurable.length} unmeasurable (tab not visible): ${unmeasurable.join(", ")}\n` +
      `    Re-run those — a throttled tab is not a result either way.`,
  );
}
if (missing.length > 0) {
  console.log(
    `\n  fixtures not registered, so their cases did not run: ${missing.join(", ")}\n` +
      `    node scripts/fixture-pdf.mjs 60 .data/fixtures/long-60.pdf\n` +
      `    npm run ingest -- "$PWD/.data/fixtures/long-60.pdf" "$PWD/.data/storage"\n` +
      `    then register the slug — see docs in scripts/fixture-pdf.mjs\n`,
  );
}
console.log(
  `\n  not covered by this harness, and not approximated:\n` +
    (NATIVE
      ? ""
      : `    · a real panel at its own scale — this run overrode deviceScaleFactor; use --native\n`) +
    `    · Safari and mobile touch — a different engine and a different gesture model\n` +
    `    · slow networks — the cold-cache cases drop the cache, not the bandwidth\n` +
    `    · a long document with heavy artwork — page count and ink are covered separately,\n` +
    `      by a 60-page flat fixture and a 12-page dense one, and never together\n` +
    `    · image decodes during a turn — these cases time frames, and a decode runs on a\n` +
    `      worker thread where it shows up only if a frame waits for it. Count them with\n` +
    `      \`node scripts/trace.mjs --url <book>\`, which reports them per phase\n`,
);
process.exit(failed.length > 0 ? 1 : 0);
