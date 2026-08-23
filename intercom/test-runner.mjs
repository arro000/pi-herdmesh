import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const tsxCli = require.resolve("tsx/cli");

function discover(directory) {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "node_modules") continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...discover(full));
    else if (entry.isFile() && entry.name.endsWith(".test.ts")) files.push(full);
  }
  return files;
}

const files = discover(root).sort((a, b) => a.localeCompare(b));
if (files.length === 0) {
  console.error("No intercom *.test.ts files discovered");
  process.exitCode = 1;
} else if (files.some((file) => !fs.existsSync(file) || fs.statSync(file).size === 0)) {
  console.error("Intercom test discovery produced a missing or empty file");
  process.exitCode = 1;
} else {
  // Keep test files in separate processes. Node's test runner executes files in
  // one process by default, so a test that temporarily changes process.env can
  // race with another file (notably PI_CODING_AGENT_DIR and broker startup).
  let firstFailureStatus = null;
  let failedFiles = 0;

  for (const file of files) {
    const relativeFile = path.relative(root, file) || path.basename(file);
    console.log(`\n=== ${relativeFile} ===`);
    const result = spawnSync(process.execPath, [tsxCli, "--test", file], { stdio: "inherit" });

    if (result.error) {
      console.error(`[${relativeFile}] failed to start: ${result.error.message}`);
      failedFiles += 1;
      if (firstFailureStatus === null) firstFailureStatus = 1;
      continue;
    }

    // A signal is an interruption rather than an ordinary test failure. Stop
    // immediately and relay it so Ctrl-C/termination has its usual semantics.
    if (result.signal) {
      process.kill(process.pid, result.signal);
    }

    if (result.status !== 0) {
      failedFiles += 1;
      if (firstFailureStatus === null) firstFailureStatus = result.status ?? 1;
    }
  }

  if (failedFiles > 0) {
    console.error(`\n${failedFiles} intercom test file${failedFiles === 1 ? "" : "s"} failed`);
    process.exitCode = firstFailureStatus ?? 1;
  } else {
    console.log(`\n${files.length} intercom test files passed`);
    process.exitCode = 0;
  }
}
