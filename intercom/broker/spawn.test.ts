import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  getBrokerLaunchSpec,
  getBrokerSpawnOptions,
  isBrokerProcessArgv,
  isSafeBrokerPid,
  readBrokerProcessArgv,
  getTsxCliPath,
  getWindowsHiddenLauncherScript,
  getWindowsBrokerCommandLine,
  getWindowsHiddenLauncherPath,
  isBrokerHealthOkMessage,
} from "./spawn.ts";
import { INTERCOM_BROKER_REVISION, INTERCOM_PROTOCOL_NAME } from "./paths.ts";

test("readBrokerProcessArgv rejects an oversized procfs command line", { skip: process.platform !== "linux" }, () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)", ...Array.from({ length: 16 }, () => "x".repeat(80 * 1024))], { stdio: "ignore" });
  try {
    assert.ok(child.pid);
    assert.equal(readBrokerProcessArgv(child.pid), null);
  } finally {
    child.kill("SIGKILL");
  }
});

test("getTsxCliPath resolves tsx cli via module resolution", () => {
  const cliPath = getTsxCliPath();
  // getTsxCliPath resolves the tsx package main entry and locates cli.mjs next
  // to it, so the path reflects the real install location (bundled under
  // extensionDir or hoisted by npm) rather than a hardcoded relative path.
  assert.equal(path.basename(cliPath), "cli.mjs");
  assert.equal(path.basename(path.dirname(cliPath)), "dist");
  assert.equal(path.basename(path.dirname(path.dirname(cliPath))), "tsx");
});

test("getTsxCliPath falls back to a flat sibling tsx install", () => {
  const storeDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-store-"));

  try {
    const extensionDir = path.join(storeDir, "node_modules", "pi-herdmesh");
    const cliPath = path.join(storeDir, "node_modules", "tsx", "dist", "cli.mjs");
    mkdirSync(extensionDir, { recursive: true });
    mkdirSync(path.dirname(cliPath), { recursive: true });
    writeFileSync(cliPath, "");

    assert.equal(getTsxCliPath(extensionDir), cliPath);
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test("getTsxCliPath keeps the nested fallback when no sibling tsx cli exists", () => {
  const storeDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-store-"));

  try {
    const extensionDir = path.join(storeDir, "pi-herdmesh");
    mkdirSync(extensionDir, { recursive: true });

    assert.equal(
      getTsxCliPath(extensionDir),
      path.join(extensionDir, "node_modules", "tsx", "dist", "cli.mjs"),
    );
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test("getWindowsHiddenLauncherPath points at the broker launcher script", () => {
  const launcherPath = getWindowsHiddenLauncherPath("C:/tmp/intercom");
  assert.equal(launcherPath, path.join("C:/tmp/intercom", "broker-launch.vbs"));
});

test("getWindowsBrokerCommandLine wraps node, resolved tsx cli, and broker path", () => {
  const commandLine = getWindowsBrokerCommandLine(
    "C:/repo/broker.ts",
    "C:/repo",
    "C:/Program Files/nodejs/node.exe",
  );
  const expectedTsxPath = getTsxCliPath("C:/repo");
  assert.equal(
    commandLine,
    `"C:/Program Files/nodejs/node.exe" "${expectedTsxPath}" "C:/repo/broker.ts"`,
  );
});

test("Windows command line quoting preserves custom commands and embedded quotes", () => {
  const commandLine = getWindowsBrokerCommandLine(
    "C:/repo/odd\"broker.ts",
    "C:/repo",
    "C:/Program Files/Pi/pi.exe",
    "custom tool",
    ["--flag", "a\"b"],
  );
  assert.equal(commandLine, String.raw`"custom tool" "--flag" "a\"b" "C:/repo/odd\"broker.ts"`);
});

test("Windows command line quoting doubles trailing backslashes", () => {
  const commandLine = getWindowsBrokerCommandLine(
    "C:\\Program Files\\Pi\\broker\\",
    "C:/repo",
    "C:/Program Files/nodejs/node.exe",
    "custom tool",
    [],
  );
  assert.equal(commandLine, String.raw`"custom tool" "C:\Program Files\Pi\broker\\"`);
});

test("getWindowsHiddenLauncherScript runs the broker command without showing a console", () => {
  const script = getWindowsHiddenLauncherScript('"C:/Program Files/nodejs/node.exe" "C:/repo/node_modules/tsx/dist/cli.mjs" "C:/repo/broker.ts"');
  assert.match(script, /WshShell\.Run/);
  assert.match(script, /, 0, False/);
});

test("getBrokerLaunchSpec uses wscript launcher on Windows without writing files", () => {
  const intercomDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-"));

  try {
    const spec = getBrokerLaunchSpec(
      "C:/repo/broker.ts",
      "npx",
      ["--no-install", "tsx"],
      "C:/repo",
      "win32",
      intercomDir,
      "C:/Program Files/nodejs/node.exe",
    );
    assert.equal(spec.command, "wscript.exe");
    assert.deepEqual(spec.args, [path.join(intercomDir, "broker-launch.vbs")]);
    assert.equal(spec.kind, "windows-launcher");
    const expectedTsxPath = getTsxCliPath("C:/repo");
    assert.equal(spec.launcherCommandLine, `"C:/Program Files/nodejs/node.exe" "${expectedTsxPath}" "C:/repo/broker.ts"`);
    assert.equal(spec.captureStartupStderr, false);
    assert.equal(existsSync(path.join(intercomDir, "broker-launch.vbs")), false);
  } finally {
    rmSync(intercomDir, { recursive: true, force: true });
  }
});

test("getBrokerLaunchSpec falls back to PATH node for a standalone Pi executable on Windows", () => {
  const intercomDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-"));

  try {
    const spec = getBrokerLaunchSpec(
      "C:/repo/broker.ts",
      "npx",
      ["--no-install", "tsx"],
      "C:/repo",
      "win32",
      intercomDir,
      "C:/Program Files/Pi/pi.exe",
    );
    assert.equal(spec.kind, "windows-launcher");
    assert.equal(spec.launcherCommandLine, `"node" "${getTsxCliPath("C:/repo")}" "C:/repo/broker.ts"`);
  } finally {
    rmSync(intercomDir, { recursive: true, force: true });
  }
});

test("getBrokerLaunchSpec uses custom broker command on Windows", () => {
  const intercomDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-"));

  try {
    const spec = getBrokerLaunchSpec("C:/repo/broker.ts", "bun", ["--smol"], "C:/repo", "win32", intercomDir, "C:/Program Files/nodejs/node.exe");
    assert.equal(spec.command, "wscript.exe");
    assert.equal(spec.kind, "windows-launcher");
    assert.equal(spec.launcherCommandLine, `"bun" "--smol" "C:/repo/broker.ts"`);
  } finally {
    rmSync(intercomDir, { recursive: true, force: true });
  }
});

test("getBrokerLaunchSpec uses node + resolved tsx for the default non-Windows launch", () => {
  const spec = getBrokerLaunchSpec("C:/repo/broker.ts", "npx", ["--no-install", "tsx"], "C:/repo", "linux", "/tmp/intercom", "/usr/bin/node");
  assert.equal(spec.command, "/usr/bin/node");
  assert.deepEqual(spec.args, [
    getTsxCliPath("C:/repo"),
    "C:/repo/broker.ts",
  ]);
  assert.equal(spec.kind, "direct");
  assert.equal(spec.captureStartupStderr, true);
});

test("getBrokerLaunchSpec falls back to PATH node for a standalone Pi executable on non-Windows", () => {
  const spec = getBrokerLaunchSpec(
    "/repo/broker.ts",
    "npx",
    ["--no-install", "tsx"],
    "/repo",
    "darwin",
    "/tmp/intercom",
    "/Applications/Pi.app/Contents/MacOS/pi",
  );
  assert.equal(spec.command, "node");
  assert.deepEqual(spec.args, [
    getTsxCliPath("/repo"),
    "/repo/broker.ts",
  ]);
  assert.equal(spec.kind, "direct");
});

test("getBrokerLaunchSpec uses custom broker command on non-Windows", () => {
  const spec = getBrokerLaunchSpec("/repo/broker.ts", "bun", [], "/repo", "linux", "/tmp/intercom", "/usr/bin/node");
  assert.equal(spec.command, "bun");
  assert.deepEqual(spec.args, ["/repo/broker.ts"]);
  assert.equal(spec.kind, "direct");
  assert.equal(spec.captureStartupStderr, false);
});

test("getBrokerSpawnOptions hides the broker console window on Windows", () => {
  const options = getBrokerSpawnOptions("C:/repo");
  assert.equal(options.windowsHide, true);
  assert.equal(options.detached, true);
  assert.deepEqual(options.stdio, ["ignore", "ignore", "pipe"]);
  assert.equal(options.cwd, "C:/repo");
});

test("getBrokerSpawnOptions keeps portable defaults on non-Windows platforms", () => {
  const options = getBrokerSpawnOptions("/repo");
  assert.equal(options.windowsHide, true);
  assert.equal(options.detached, true);
  assert.deepEqual(options.stdio, ["ignore", "ignore", "pipe"]);
  assert.equal(options.cwd, "/repo");
});

test("getBrokerSpawnOptions can keep custom broker stderr ignored", () => {
  const options = getBrokerSpawnOptions("/repo", process.env, false);
  assert.equal(options.detached, true);
  assert.equal(options.stdio, "ignore");
  assert.equal(options.cwd, "/repo");
});

test("getBrokerSpawnOptions passes an absolute PI_CODING_AGENT_DIR to the broker", () => {
  const options = getBrokerSpawnOptions("/repo", { PI_CODING_AGENT_DIR: "relative-agent" });
  assert.equal(options.env.PI_CODING_AGENT_DIR, path.resolve("relative-agent"));
});

test("spawnBrokerIfNeeded includes stderr from default broker startup failures", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-spawn-"));
  const extensionDir = path.join(root, "pi-herdmesh");
  const brokerDir = path.join(extensionDir, "broker");
  const fakeTsxCli = path.join(extensionDir, "node_modules", "tsx", "dist", "cli.mjs");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

  try {
    mkdirSync(brokerDir, { recursive: true });
    mkdirSync(path.dirname(fakeTsxCli), { recursive: true });
    writeFileSync(path.join(extensionDir, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(fakeTsxCli, "process.stderr.write('fake tsx failed\\n'); process.exit(1);\n");

    const sourceDir = path.dirname(fileURLToPath(import.meta.url));
    for (const fileName of ["spawn.ts", "framing.ts", "paths.ts", "safe-files.ts"]) {
      cpSync(path.join(sourceDir, fileName), path.join(brokerDir, fileName));
    }

    process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
    const moduleUrl = `${pathToFileURL(path.join(brokerDir, "spawn.ts")).href}?case=${Date.now()}`;
    const imported = await import(moduleUrl) as typeof import("./spawn.ts");

    await assert.rejects(
      () => imported.spawnBrokerIfNeeded("npx", ["--no-install", "tsx"]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Intercom broker exited before startup with code 1/);
        assert.match(error.message, /Broker stderr:\nfake tsx failed/);
        return true;
      },
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("broker PID argv verification accepts loader wrappers only for the exact entrypoint", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-broker-argv-"));
  const expected = path.join(root, "nested package", "broker.ts");
  mkdirSync(path.dirname(expected), { recursive: true });
  writeFileSync(expected, "export {};\n");
  try {
    const tsxArgv = ["/usr/bin/node", path.join(root, "tsx", "cli.mjs"), expected];
    const loaderArgv = ["/usr/bin/node", "--import", path.join(root, "tsx", "loader.mjs"), expected];
    assert.equal(isBrokerProcessArgv(tsxArgv, expected), true);
    assert.equal(isBrokerProcessArgv(loaderArgv, expected), true);
    assert.equal(isBrokerProcessArgv([...tsxArgv.slice(0, -1), `${expected}.bak`], expected), false);
    assert.equal(isBrokerProcessArgv([...tsxArgv.slice(0, -1), path.join(root, "other", "broker.ts")], expected), false);
    assert.equal(isBrokerProcessArgv(["/usr/bin/node", "--eval", `require(${JSON.stringify(expected)})`], expected), false);
    assert.equal(readBrokerProcessArgv(999_999_999), null);
    assert.equal(isSafeBrokerPid(process.pid, { reachable: true, brokerPid: process.pid }, expected), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isBrokerHealthOkMessage requires every compatible health field", () => {
  const health = { type: "health_ok", requestId: "req-1", protocol: INTERCOM_PROTOCOL_NAME, version: 1, brokerRevision: INTERCOM_BROKER_REVISION };
  assert.equal(isBrokerHealthOkMessage(health, "req-1"), true);
  for (const key of ["type", "requestId", "protocol", "version", "brokerRevision"] as const) {
    assert.equal(isBrokerHealthOkMessage({ ...health, [key]: key === "version" || key === "brokerRevision" ? 0 : "wrong" }, "req-1"), false, key);
  }
  assert.equal(isBrokerHealthOkMessage({ ...health, brokerRevision: INTERCOM_BROKER_REVISION - 1 }, "req-1"), false);
  assert.equal(isBrokerHealthOkMessage({ ...health, brokerRevision: undefined }, "req-1"), false);
  assert.equal(isBrokerHealthOkMessage({ ...health, requestId: "req-2" }, "req-1"), false);
  assert.equal(isBrokerHealthOkMessage(null, "req-1"), false);
  assert.equal(isBrokerHealthOkMessage([], "req-1"), false);
  assert.equal(isBrokerHealthOkMessage("ok", "req-1"), false);
});

test("safe broker PID checks fail closed for unreachable or mismatched health", () => {
  const expected = fileURLToPath(import.meta.url).replace(/spawn\.test\.ts$/, "spawn.ts");
  assert.equal(isSafeBrokerPid(process.pid + 1, { reachable: false }), false);
  assert.equal(isSafeBrokerPid(process.pid + 1, { reachable: true, brokerPid: process.pid }), false);
  assert.equal(isSafeBrokerPid(process.pid, { reachable: true }), false);
  assert.equal(isSafeBrokerPid(999_999_999, { reachable: true }, expected), false);
});
