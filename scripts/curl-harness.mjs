/**
 * Shared plumbing for the curl renderer's browser-driven checks.
 *
 * `curl-probe.mjs` asks whether the colours match; `curl-shots.mjs` asks what the
 * silhouette looks like. Both need a served bundle, a Chrome speaking CDP and a
 * clipped screenshot, and neither needs Next, a database or an ingest run — so this
 * serves the three files itself off the storage root.
 *
 * Nothing here measures frame times. If that changes, it has to go through
 * `requireProduction` in `target.mjs` first: two investigations in this repo have
 * already been lost to timings taken off a dev server.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const CHROME =
  process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const has = (flag) => process.argv.includes(flag);
export const arg = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")
    ? process.argv[i + 1]
    : fallback;
};

/*
 * esbuild resolved as the *viewer* resolves it, not as this script would.
 *
 * The root and the viewer now agree on 0.24.2 — see the note in the root package.json — so this
 * currently resolves the same copy either way. It is written this way deliberately anyway: a
 * harness that claims the shaders survive a build has to bundle with the compiler that performs
 * that build, and a bundle-size figure is only comparable to SPEC.md §3 if it comes off the same
 * one. If the two ever diverge again, this keeps testing what ships rather than what is nearest.
 *
 * They did diverge, for a while: the root had tsx's transitive 0.28.1, which refuses the viewer's
 * `safari14` target outright and fails on `controller.ts`. Bundling from the root simply did not
 * work, which is how the split was found.
 */
const viewerRequire = createRequire(new URL("../packages/viewer/package.json", import.meta.url));
const esbuild = viewerRequire("esbuild");

/*
 * The same GLSL strip the viewer's build applies.
 *
 * Not an optimisation here — a correctness requirement. Verifying the commented shaders and
 * shipping the stripped ones would make every check in this suite a check of a different
 * program, and the strip is exactly the kind of transform that can break a shader in a way
 * only a GL context notices.
 */
const { stripGlslPlugin } = await import("../packages/curl/strip-glsl.mjs");

/**
 * Bundle the probe the way the viewer bundles itself.
 *
 * One IIFE, no loader, no module system on the page (SPEC.md §3). If a shader cannot
 * survive that it cannot ship, and finding out here costs seconds.
 */
export async function bundle() {
  const probe = await esbuild.build({
    entryPoints: ["packages/curl/probe.ts"],
    bundle: true,
    format: "iife",
    target: ["es2020", "safari14"],
    write: false,
    logLevel: "silent",
    plugins: [stripGlslPlugin],
  });
  const shipped = await esbuild.build({
    entryPoints: ["packages/curl/src/index.ts"],
    bundle: true,
    format: "iife",
    globalName: "Curl",
    target: ["es2020", "safari14"],
    minify: true,
    write: false,
    logLevel: "silent",
    plugins: [stripGlslPlugin],
  });
  return {
    js: probe.outputFiles[0].text,
    probeKb: Buffer.byteLength(probe.outputFiles[0].text) / 1024,
    shippedKb: Buffer.byteLength(shipped.outputFiles[0].text) / 1024,
  };
}

/** Page rasters straight off the storage root — no manifest, no HTTP fetch. */
export function pages(slug, wanted) {
  const storage = process.env.STORAGE_DIR ?? join(process.cwd(), ".data/storage");
  const dir = join(storage, "books", slug, "pages");
  if (!existsSync(dir)) {
    console.error(`\n  No pages at ${dir}.\n  Run: npm run ingest\n`);
    process.exit(1);
  }
  const available = readdirSync(dir)
    .filter((f) => f.endsWith(".screen.webp"))
    .sort();
  const picked = wanted ?? available;
  return picked.map((name) => ({
    name,
    bytes: readFileSync(join(dir, available.includes(name) ? name : available[0])),
  }));
}

/** Serve an HTML page, the bundle and some page rasters on a free port. */
export async function serve({ html, js, rasters }) {
  const routes = {
    "/": ["text/html; charset=utf-8", html],
    "/probe.js": ["text/javascript; charset=utf-8", js],
  };
  rasters.forEach((raster, i) => {
    routes[`/page-${i}.webp`] = ["image/webp", raster.bytes];
  });

  const server = createServer((request, response) => {
    const hit = routes[new URL(request.url, "http://x").pathname];
    if (!hit) {
      response.writeHead(404).end();
      return;
    }
    // No caching. A stale bundle answering a question about a shader that changed is
    // an hour lost to a diff that was never testing the new code.
    response.writeHead(200, { "content-type": hit[0], "cache-control": "no-store" });
    response.end(hit[1]);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

/**
 * Launch Chrome and attach to it over CDP.
 *
 * `headless` passes `--use-gl=angle` explicitly, matching `visual.mjs`: headless
 * with no GL flag falls back to a software path that is not the one readers get, and
 * a curl judged on it is a curl judged on the wrong rasteriser.
 */
export async function launch({ headless = false, width, height, dpr = 1 } = {}) {
  const port = 9500 + Math.floor(Math.random() * 60);
  const chrome = spawn(
    CHROME,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=/tmp/curl-harness-${port}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1200,900",
      "--window-position=20,20",
      ...(headless ? ["--headless=new", "--hide-scrollbars", "--use-gl=angle"] : []),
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
    console.error("\n  Chrome never opened a debuggable page\n");
    process.exit(1);
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => (ws.onopen = resolve));
  let id = 0;
  const pending = new Map();
  /*
   * CDP events, which this used to drop on the floor.
   *
   * Everything here was request/response until something needed to *watch* — a screencast
   * delivers frames as unsolicited `Page.screencastFrame` events and there is no way to poll for
   * them. Events carry a `method` and no `id`, which is exactly how they are told apart.
   */
  const listeners = new Map();
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      return;
    }
    if (message.method) {
      for (const fn of listeners.get(message.method) ?? []) fn(message.params ?? {});
    }
  };

  /** Subscribe to a CDP event. Returns an unsubscribe. */
  const onEvent = (method, fn) => {
    if (!listeners.has(method)) listeners.set(method, new Set());
    listeners.get(method).add(fn);
    return () => listeners.get(method)?.delete(fn);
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
  if (width && height) {
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: false,
    });
  }

  /** Wait out two frames, so a change has been drawn *and* composited. */
  const settle = () =>
    evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

  const shoot = async (clip) => {
    await settle();
    const shot = await send("Page.captureScreenshot", {
      format: "png",
      clip,
      captureBeyondViewport: true,
      fromSurface: true,
    });
    return Buffer.from(shot.result.data, "base64");
  };

  /** Which rasteriser drew this, so a shot can be attributed to a GPU. */
  const gpu = async (canvasId = "gl") =>
    (await evaluate(
      `(() => { const c = document.getElementById(${JSON.stringify(canvasId)})?.getContext('webgl2'); ` +
        `if (!c) return 'no context'; const d = c.getExtension('WEBGL_debug_renderer_info'); ` +
        `return d ? c.getParameter(d.UNMASKED_RENDERER_WEBGL) : 'unknown'; })()`,
    )) ?? "unknown";

  return { chrome, send, evaluate, settle, shoot, gpu, onEvent, close: () => chrome.kill() };
}

/** Poll until the probe reports, then fail loudly if it reported a problem. */
export async function awaitProbe(evaluate, onFail) {
  let probe;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    probe = await evaluate("window.curlProbe ?? null");
    if (probe) break;
  }
  if (!probe) await onFail("The probe never reported. Is the bundle throwing?");
  if (!probe.ok) await onFail(`The renderer declined to start: ${probe.reason}`);
  return probe;
}
