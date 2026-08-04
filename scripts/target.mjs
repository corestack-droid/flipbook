/**
 * Is this URL served by a development server?
 *
 * Performance numbers from `next dev` are not numbers about this product. The dev server
 * interleaves compilation, HMR bookkeeping and its own runtime scheduling with the page,
 * and those arrive as main-thread tasks in the hundreds of milliseconds — indistinguishable
 * from a real stall by anything except attribution.
 *
 * This has cost the project two separate investigations. The first found 234ms frames that
 * production rendered in 18ms. The second, weeks later, chased 100-250ms pauses across a
 * profiler, a timeline trace, sixteen warm turns and eight cold DPR-2 trials before the
 * readout named them: `task 245 · callbacks 0 · style+layout 0`, all main thread, no fold
 * work at all. Production was clean at 17.6ms on the first try.
 *
 * Knowing that is not enough, evidently, so it lives in the tooling now: anything measuring
 * smoothness refuses a dev target unless asked twice.
 *
 * Detection reads the page the caller actually named and looks for the dev runtime in it.
 * `react-refresh.js` is the reliable marker: the dev server always serves it and a
 * production build never does. Checked against both servers rather than reasoned about —
 * the first attempt probed `/_next/webpack-hmr`, which sounds definitive and returns 404 on
 * Next 15 because the endpoint is a websocket upgrade. That guard passed a dev server
 * straight through, which is the one thing it existed to prevent.
 */
const DEV_MARKERS = [
  "/_next/static/chunks/react-refresh.js",
  "/_next/static/chunks/webpack.js",
];

/** @returns {Promise<"dev" | "production" | "unknown">} */
export async function serverKind(url) {
  try {
    const response = await fetch(url, { redirect: "follow" });
    if (!response.ok && response.status >= 500) return "unknown";
    const html = await response.text();
    return DEV_MARKERS.some((marker) => html.includes(marker)) ? "dev" : "production";
  } catch {
    return "unknown";
  }
}

/**
 * Refuse to benchmark a dev server.
 *
 * `allowDev` exists because attributing a dev-only pause is a legitimate thing to want to
 * do — that is how the last one was identified — but it has to be asked for out loud.
 */
export async function requireProduction(url, { allowDev = false } = {}) {
  const kind = await serverKind(url);
  if (kind === "unknown") {
    console.error(`\n  Nothing is serving ${new URL(url).origin}.\n`);
    process.exit(1);
  }
  if (kind === "dev" && !allowDev) {
    console.error(
      `\n  ${new URL(url).origin} is a development server, and its frame times are not this\n` +
        `  product's frame times — dev compilation and HMR land as main-thread tasks in the\n` +
        `  hundreds of milliseconds. Two investigations have died on this.\n\n` +
        `  Measure a production build:\n` +
        `    npm run build\n` +
        `    PORT=3001 npm run start\n\n` +
        `  Or pass --allow-dev if a development-only pause is what you are looking for.\n`,
    );
    process.exit(1);
  }
  return kind;
}
