/**
 * Run the whole thing locally, in one terminal.
 *
 * Two processes are needed and only one of them is obvious. The web app serves
 * pages; the **worker** rasterises PDFs. Without the worker an upload sits at
 * "pending" for ever and the app looks broken while being perfectly fine — which
 * is exactly the confusion this script exists to prevent.
 *
 * Prefixed output, so it is clear which process said what, and a shared fate: if
 * either one exits, both stop. A half-running stack is worse than a stopped one,
 * because it fails in a way that looks like a bug in the code.
 *
 *   npm run local     — build the viewer bundle, then start both
 *   npm run dev:all   — start both, assuming the bundle is current
 */
import { spawn } from "node:child_process";
import { createConnection } from "node:net";

const WEB_PORT = Number(process.env.PORT ?? 3000);

const parts = [
  { name: "web", colour: "[36m", args: ["run", "dev", "--workspace", "apps/web"] },
  { name: "worker", colour: "[35m", args: ["run", "dev", "--workspace", "apps/worker"] },
];

const RESET = "[0m";
const DIM = "[2m";

/** Is something already listening? Two web servers on one port is a confusing hour. */
function portBusy(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 700);
  });
}

if (await portBusy(WEB_PORT)) {
  console.error(
    `\n  Port ${WEB_PORT} is already in use — something is serving there already.\n` +
      `  Stop it first, or run with a different port:  PORT=3001 npm run dev:all\n`,
  );
  process.exit(1);
}

console.log(
  `\n${DIM}  database  ${process.env.DATABASE_URL ?? "(unset)"}\n` +
    `  storage   ${process.env.STORAGE_DIR ?? "(unset)"}\n` +
    `  web       http://localhost:${WEB_PORT}${RESET}\n`,
);

const children = [];
let stopping = false;

const stopAll = (code) => {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  // Give them a moment to close database handles before the process goes.
  setTimeout(() => process.exit(code), 400);
};

for (const part of parts) {
  const child = spawn("npm", part.args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  children.push(child);

  const tag = `${part.colour}${part.name.padEnd(6)}${RESET} `;
  const relay = (stream) => {
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      // The last element is a partial line; keep it for the next chunk so a log
      // message is never split across two prefixes.
      buffer = lines.pop() ?? "";
      for (const line of lines) console.log(tag + line);
    });
  };
  relay(child.stdout);
  relay(child.stderr);

  child.on("exit", (code) => {
    if (!stopping) console.log(`${tag}exited (${code ?? "signal"}) — stopping the rest`);
    stopAll(code ?? 1);
  });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => stopAll(0));
}
