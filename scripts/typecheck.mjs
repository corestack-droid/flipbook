import { execFileSync } from "node:child_process";

const projects = [
  "packages/core",
  "packages/fold",
  "packages/curl",
  "packages/db",
  "packages/ingest",
  "packages/viewer",
  "apps/worker",
  "apps/web",
];

let failed = false;

for (const project of projects) {
  process.stdout.write(`  ${project.padEnd(18)}`);
  try {
    execFileSync("npx", ["tsc", "-p", `${project}/tsconfig.json`, "--noEmit"], {
      stdio: "pipe",
    });
    console.log("clean");
  } catch (error) {
    failed = true;
    console.log("FAILED");
    console.log(String(error.stdout ?? error.message));
  }
}

process.exit(failed ? 1 : 0);
