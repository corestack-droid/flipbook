/**
 * Does a built deployment actually serve?
 *
 * Between `npm run build` and pointing a domain at something, there is a gap that
 * unit tests do not cover: the headers a host rewrites, the database it cannot
 * reach, the storage driver it resolved differently from the worker. This is the
 * cheapest thing that closes it — a handful of requests against a running
 * production build, each asserting something that has been wrong before.
 *
 *   npm run smoke                        # builds nothing; starts `npm start` on :3001
 *   npm run smoke -- --url https://…     # checks a host that is already up
 *
 * Deliberately not a benchmark and deliberately not the dev server: `next dev`
 * serves different headers and different code, so a green smoke test there proves
 * nothing about the thing being deployed. `requireProduction` enforces that.
 */
import { spawn } from "node:child_process";
import { requireProduction } from "./target.mjs";

const args = process.argv.slice(2);
const urlArg = args.includes("--url") ? args[args.indexOf("--url") + 1] : null;
const PORT = Number(process.env.PORT ?? 3001);
const base = (urlArg ?? `http://localhost:${PORT}`).replace(/\/$/, "");

const results = [];
const check = (ok, name, detail) => {
  results.push({ ok, name, detail });
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? `\n      ${detail}` : ""}`);
};

let server = null;
if (!urlArg) {
  console.log(`\n  starting a production server on :${PORT}\n`);
  server = spawn("npm", ["run", "start"], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = [];
  server.stdout.on("data", (d) => log.push(String(d)));
  server.stderr.on("data", (d) => log.push(String(d)));

  const deadline = Date.now() + 90_000;
  let up = false;
  while (Date.now() < deadline && !up) {
    await new Promise((r) => setTimeout(r, 1000));
    up = await fetch(`${base}/api/health`).then(() => true).catch(() => false);
    if (server.exitCode !== null) break;
  }
  if (!up) {
    console.error(`\n  the server never came up.\n\n${log.join("").slice(-2000)}\n`);
    process.exit(1);
  }
}

const stop = () => server?.kill("SIGTERM");

try {
  // A development build would pass most of what follows while proving none of it.
  await requireProduction(base);

  /* ── Dependencies, as the app itself reports them ───────────────────────── */

  const health = await fetch(`${base}/api/health`);
  const body = await health.json().catch(() => ({}));
  check(health.status === 200 && body.ok === true, "/api/health is green", describeHealth(body));
  // Worth printing even when green: a web app on R2 and a worker on the filesystem
  // both pass their own probe and cannot see each other's files.
  if (body.checks?.storage?.detail) console.log(`      storage driver: ${body.checks.storage.detail}`);

  /* ── The landing page, and the headers every route carries ──────────────── */

  const home = await fetch(`${base}/`);
  check(home.ok, "the landing page renders", home.ok ? undefined : `HTTP ${home.status}`);

  const csp = home.headers.get("content-security-policy") ?? "";
  check(csp.includes("frame-ancestors 'none'"), "authoring routes refuse to be framed");
  check(home.headers.get("x-frame-options") === "DENY", "…and say so to browsers without CSP");
  check(
    (home.headers.get("strict-transport-security") ?? "").includes("max-age="),
    "HSTS is sent",
  );
  check(home.headers.get("x-content-type-options") === "nosniff", "sniffing is off");

  /* ── The one header inversion that breaks every embed on the internet ───── */

  const embed = await fetch(`${base}/embed/smoketest`);
  const embedCsp = embed.headers.get("content-security-policy") ?? "";
  check(
    embedCsp.includes("frame-ancestors *"),
    "the embed route may be framed by anybody",
    embedCsp.includes("frame-ancestors 'none'") ? "it inherited the catch-all rule — every embed is broken" : undefined,
  );
  check(
    embed.headers.get("x-frame-options") === null,
    "…and carries no X-Frame-Options to contradict it",
    embed.headers.get("x-frame-options") ? `got ${embed.headers.get("x-frame-options")}` : undefined,
  );

  /* ── A route that touches Postgres, and one that touches storage ────────── */

  const shelf = await fetch(`${base}/api/books`);
  check(
    shelf.status === 200,
    "the shelf answers",
    shelf.status === 200 ? undefined : `HTTP ${shelf.status} — this route reads the database`,
  );

  const missing = await fetch(`${base}/assets/books/smoketest/pages/0000.screen.webp`);
  check(
    missing.status === 404,
    "a missing asset is a clean 404",
    missing.status === 404
      ? undefined
      : missing.status === 500
        ? "500 means the storage driver threw — it is misconfigured"
        : `HTTP ${missing.status}`,
  );
} finally {
  stop();
}

const failed = results.filter((r) => !r.ok);
console.log(
  failed.length === 0
    ? `\n  ${results.length} checks, all green — ${base}\n`
    : `\n  ${failed.length} of ${results.length} checks failed — ${base}\n`,
);
process.exit(failed.length > 0 ? 1 : 0);

/** Which dependency is unhappy, from the probe's own answer. */
function describeHealth(body) {
  if (body.ok === true) return undefined;
  const bad = Object.entries(body.checks ?? {})
    .filter(([, c]) => !c.ok)
    .map(([name, c]) => `${name}: ${c.detail ?? "not ok"}`);
  return bad.length > 0 ? bad.join("; ") : "no answer from the probe";
}
