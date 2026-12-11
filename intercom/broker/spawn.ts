import { spawn } from "child_process";
import { closeSync, existsSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import net from "net";
import { randomUUID } from "crypto";
import { createMessageReader, writeMessage } from "./framing.ts";
import { createRuntimeFile, readRuntimeFile, removeRuntimeFile } from "./safe-files.ts";
import {
  ensureIntercomRuntimeDir,
  getAgentDirPath,
  getBrokerConnectTarget,
  getIntercomDirPath,
  INTERCOM_PROTOCOL_NAME,
  INTERCOM_PROTOCOL_VERSION,
  INTERCOM_BROKER_REVISION,
  INTERCOM_RUNTIME_FILE_MODE,
  restrictIntercomRuntimeFile,
  type BrokerConnectTarget,
} from "./paths.ts";

const INTERCOM_DIR = getIntercomDirPath();
const EXTENSION_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const BROKER_ENTRYPOINT = join(dirname(fileURLToPath(import.meta.url)), "broker.ts");
const BROKER_PID = join(INTERCOM_DIR, "broker.pid");
const BROKER_SPAWN_LOCK = join(INTERCOM_DIR, "broker.spawn.lock");
const BROKER_STARTUP_STDERR_LIMIT = 4_000;
/** Bound procfs argv reads before converting attacker-controlled process data. */
const BROKER_ARGV_MAX_BYTES = 1024 * 1024;
const BROKER_ARGV_READ_CHUNK_BYTES = 64 * 1024;

type BrokerLaunchSpec =
  | {
    kind: "direct";
    command: string;
    args: string[];
    captureStartupStderr: boolean;
  }
  | {
    kind: "windows-launcher";
    command: string;
    args: string[];
    launcherPath: string;
    launcherCommandLine: string;
    captureStartupStderr: boolean;
  };

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function getTsxCliPath(extensionDir: string = EXTENSION_DIR): string {
  // Resolve tsx via Node's module resolution so it works regardless of whether
  // tsx is bundled under extensionDir/node_modules or hoisted to a workspace
  // root by npm. We resolve the tsx package main entry (its "exports" field
  // does not expose ./dist/cli.mjs as a subpath) and then locate cli.mjs next
  // to it. If resolution fails, prefer the flat plugin-store layout before the
  // legacy nested fallback.
  try {
    const requireFromExtension = createRequire(join(extensionDir, "package.json"));
    const tsxMain = requireFromExtension.resolve("tsx");
    return join(dirname(tsxMain), "cli.mjs");
  } catch {
    const siblingTsxCli = join(extensionDir, "..", "tsx", "dist", "cli.mjs");
    if (existsSync(siblingTsxCli)) {
      return siblingTsxCli;
    }
    return join(extensionDir, "node_modules", "tsx", "dist", "cli.mjs");
  }
}

/** Quote one argument using the CommandLineToArgvW escaping rules.
 *
 * WScript.Run eventually hands this command line to CreateProcess. Doubling
 * quotes (the VBScript string escaping rule) is not enough: embedded quotes
 * and trailing backslashes must also be escaped for Windows argv parsing.
 */
function quoteWindowsArg(value: string): string {
  let quoted = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === '"') {
      quoted += "\\".repeat(backslashes * 2 + 1);
      quoted += '"';
      backslashes = 0;
      continue;
    }
    quoted += "\\".repeat(backslashes);
    quoted += character;
    backslashes = 0;
  }
  // Backslashes immediately before the closing quote need doubling too.
  quoted += "\\".repeat(backslashes * 2);
  return `${quoted}"`;
}

export function getWindowsHiddenLauncherPath(intercomDir: string = INTERCOM_DIR): string {
  return join(intercomDir, "broker-launch.vbs");
}

function usesDefaultBrokerCommand(brokerCommand: string, brokerArgs: string[]): boolean {
  return brokerCommand === "npx"
    && brokerArgs.length === 2
    && brokerArgs[0] === "--no-install"
    && brokerArgs[1] === "tsx";
}

function getNodeCommand(nodePath: string): string {
  const executableName = nodePath.split(/[\\/]/).pop();
  return executableName && /^node(?:js)?(?:\.exe)?$/i.test(executableName)
    ? nodePath
    : "node";
}

export function getWindowsBrokerCommandLine(
  brokerPath: string,
  extensionDir: string = EXTENSION_DIR,
  nodePath: string = process.execPath,
  brokerCommand = "npx",
  brokerArgs: string[] = ["--no-install", "tsx"],
): string {
  if (usesDefaultBrokerCommand(brokerCommand, brokerArgs)) {
    return [quoteWindowsArg(getNodeCommand(nodePath)), quoteWindowsArg(getTsxCliPath(extensionDir)), quoteWindowsArg(brokerPath)].join(" ");
  }

  return [quoteWindowsArg(brokerCommand), ...brokerArgs.map(quoteWindowsArg), quoteWindowsArg(brokerPath)].join(" ");
}

export function getWindowsHiddenLauncherScript(commandLine: string): string {
  return [
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.Run "${commandLine.replace(/"/g, '""')}", 0, False`,
    'Set WshShell = Nothing',
    '',
  ].join("\r\n");
}

interface BrokerHealthCheck {
  reachable: boolean;
  compatible: boolean;
  brokerPid?: number;
}

export function isBrokerHealthOkMessage(message: unknown, requestId: string): boolean {
  if (typeof message !== "object" || message === null || !("type" in message)) {
    return false;
  }
  const response = message as Record<string, unknown>;
  return response.type === "health_ok"
    && response.requestId === requestId
    && response.protocol === INTERCOM_PROTOCOL_NAME
    && response.version === INTERCOM_PROTOCOL_VERSION
    && response.brokerRevision === INTERCOM_BROKER_REVISION;
}

function writeWindowsHiddenLauncher(
  commandLine: string,
  launcherPath: string = getWindowsHiddenLauncherPath(),
): string {
  ensureIntercomRuntimeDir(dirname(launcherPath));
  createRuntimeFile(launcherPath, getWindowsHiddenLauncherScript(commandLine), { mode: INTERCOM_RUNTIME_FILE_MODE, platform: "win32" });
  restrictIntercomRuntimeFile(launcherPath, "win32");
  return launcherPath;
}

export function getBrokerLaunchSpec(
  brokerPath: string,
  brokerCommand: string,
  brokerArgs: string[],
  extensionDir: string = EXTENSION_DIR,
  platform: NodeJS.Platform = process.platform,
  intercomDir: string = INTERCOM_DIR,
  nodePath: string = process.execPath,
): BrokerLaunchSpec {
  if (platform === "win32") {
    const launcherPath = getWindowsHiddenLauncherPath(intercomDir);
    return {
      kind: "windows-launcher",
      command: "wscript.exe",
      args: [launcherPath],
      launcherPath,
      launcherCommandLine: getWindowsBrokerCommandLine(brokerPath, extensionDir, nodePath, brokerCommand, brokerArgs),
      captureStartupStderr: false,
    };
  }

  if (usesDefaultBrokerCommand(brokerCommand, brokerArgs)) {
    return {
      kind: "direct",
      command: getNodeCommand(nodePath),
      args: [getTsxCliPath(extensionDir), brokerPath],
      captureStartupStderr: true,
    };
  }

  return {
    kind: "direct",
    command: brokerCommand,
    args: [...brokerArgs, brokerPath],
    captureStartupStderr: false,
  };
}

export function getBrokerSpawnOptions(
  extensionDir: string = EXTENSION_DIR,
  env: NodeJS.ProcessEnv = process.env,
  captureStderr = true,
): {
  detached: true;
  stdio: "ignore" | ["ignore", "ignore", "pipe"];
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsHide: true;
} {
  return {
    detached: true,
    stdio: captureStderr ? ["ignore", "ignore", "pipe"] : "ignore",
    cwd: extensionDir,
    env: { ...env, PI_CODING_AGENT_DIR: getAgentDirPath(env), NODE_NO_WARNINGS: "1" },
    windowsHide: true,
  };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export async function spawnBrokerIfNeeded(brokerCommand: string, brokerArgs: string[]): Promise<void> {
  ensureIntercomRuntimeDir(INTERCOM_DIR);

  if ((await checkBrokerHealth()).compatible) {
    return;
  }

  const ownsLock = acquireSpawnLock();
  if (!ownsLock) {
    await waitForBroker();
    return;
  }

  try {
    // Recheck after taking the lock. Another client may have upgraded the
    // broker between the optimistic probe and lock acquisition.
    const health = await checkBrokerHealth();
    if (health.compatible) {
      return;
    }
    if (health.reachable) {
      await replaceIncompatibleBroker(health);
    }

    const brokerPath = BROKER_ENTRYPOINT;
    const launch = getBrokerLaunchSpec(brokerPath, brokerCommand, brokerArgs);
    if (launch.kind === "windows-launcher") {
      writeWindowsHiddenLauncher(launch.launcherCommandLine, launch.launcherPath);
    }
    const child = spawn(launch.command, launch.args, getBrokerSpawnOptions(EXTENSION_DIR, process.env, launch.captureStartupStderr));
    let brokerStderr = "";
    const rememberBrokerStderr = (chunk: Buffer | string) => {
      brokerStderr = `${brokerStderr}${chunk.toString()}`.slice(-BROKER_STARTUP_STDERR_LIMIT);
    };
    const brokerStartupError = (message: string, cause?: unknown) => {
      const stderr = brokerStderr.trim();
      const errorMessage = stderr ? `${message}\nBroker stderr:\n${stderr}` : message;
      return cause === undefined ? new Error(errorMessage) : new Error(errorMessage, { cause });
    };
    child.stderr?.on("data", rememberBrokerStderr);
    if (child.stderr instanceof net.Socket) child.stderr.unref();
    child.unref();

    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        child.stderr?.off("data", rememberBrokerStderr);
        child.stderr?.resume();
        child.off("error", onError);
        child.off("close", onExit);
      };

      const onError = (error: Error) => {
        cleanup();
        reject(brokerStartupError(`Failed to spawn intercom broker: ${error.message}`, error));
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (launch.kind === "windows-launcher" && code === 0 && signal === null) {
          return;
        }
        cleanup();
        if (signal) {
          reject(brokerStartupError(`Intercom broker exited before startup with signal ${signal}`));
          return;
        }
        reject(brokerStartupError(`Intercom broker exited before startup with code ${code ?? "unknown"}`));
      };

      child.once("error", onError);
      child.once("close", onExit);
      waitForBroker().then(() => {
        cleanup();
        resolve();
      }, (error) => {
        cleanup();
        const startupError = toError(error);
        reject(brokerStartupError(startupError.message, startupError));
      });
    });
  } finally {
    releaseSpawnLock();
  }
}

async function isBrokerRunning(): Promise<boolean> {
  return (await checkBrokerHealth()).compatible;
}

function connectToBrokerTarget(target: BrokerConnectTarget): net.Socket {
  return typeof target === "string"
    ? net.connect(target)
    : net.connect({ host: target.host, port: target.port });
}

function checkBrokerHealth(): Promise<BrokerHealthCheck> {
  return new Promise((resolve) => {
    let target: BrokerConnectTarget;
    try {
      target = getBrokerConnectTarget();
    } catch {
      resolve({ reachable: false, compatible: false });
      return;
    }

    const socket = connectToBrokerTarget(target);
    const requestId = randomUUID();
    const expectedStateId = typeof target === "string" ? undefined : target.stateId;
    let settled = false;
    let connected = false;
    const finish = (result: BrokerHealthCheck) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.off("data", reader);
      socket.destroy();
      resolve(result);
    };
    const onConnect = () => {
      connected = true;
      try {
        writeMessage(socket, {
          type: "health",
          requestId,
          ...(expectedStateId ? { stateId: expectedStateId } : {}),
        });
      } catch {
        finish({ reachable: true, compatible: false });
      }
    };
    const onError = () => finish({ reachable: connected, compatible: false });
    const reader = createMessageReader((message) => {
      const response = typeof message === "object" && message !== null
        ? message as Record<string, unknown>
        : undefined;
      const brokerPid = typeof response?.brokerPid === "number"
        && Number.isSafeInteger(response.brokerPid)
        && response.brokerPid > 0
        ? response.brokerPid
        : undefined;
      finish({
        reachable: true,
        compatible: isBrokerHealthOkMessage(message, requestId),
        ...(brokerPid === undefined ? {} : { brokerPid }),
      });
    }, () => finish({ reachable: connected, compatible: false }));
    socket.on("connect", onConnect);
    socket.on("error", onError);
    socket.on("data", reader);
    const timeout = setTimeout(() => finish({ reachable: connected, compatible: false }), 1000);
  });
}

function checkSocketConnectable(): Promise<boolean> {
  return checkBrokerHealth().then((result) => result.reachable);
}

function readTrustedBrokerPid(): number | null {
  try {
    const pid = Number.parseInt(readRuntimeFile(BROKER_PID).trim(), 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function isBrokerProcessArgv(argv: readonly string[], expectedBrokerPath: string = BROKER_ENTRYPOINT): boolean {
  let expectedRealPath: string;
  try {
    expectedRealPath = realpathSync(resolve(expectedBrokerPath));
  } catch {
    return false;
  }

  // tsx and node-loader launchers add their own argv entries. Only accept an
  // argv entry whose basename is an allowed broker script and whose realpath is
  // exactly this package's broker entrypoint. This rejects broker.ts.bak,
  // lookalike packages, and --loader/--import arguments from other paths.
  for (const argument of argv) {
    const candidateName = basename(argument);
    if (candidateName !== "broker.ts"
      && candidateName !== "broker.js"
      && candidateName !== "broker.mjs"
      && candidateName !== "broker.cjs") {
      continue;
    }
    try {
      if (realpathSync(resolve(argument)) === expectedRealPath) {
        return true;
      }
    } catch {
      // Ignore non-path argv entries and continue looking for the script.
    }
  }
  return false;
}

export function readBrokerProcessArgv(pid: number): string[] | null {
  if (pid === process.pid || process.platform !== "linux") {
    // Windows has no safe, portable process-argv inspection. macOS also lacks
    // procfs; fail closed rather than falling back to substring matching.
    return null;
  }
  try {
    const descriptor = openSync(`/proc/${pid}/cmdline`, "r");
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      while (true) {
        const chunk = Buffer.allocUnsafe(Math.min(BROKER_ARGV_READ_CHUNK_BYTES, BROKER_ARGV_MAX_BYTES + 1 - total));
        const count = readSync(descriptor, chunk, 0, chunk.length, null);
        if (count === 0) break;
        total += count;
        if (total > BROKER_ARGV_MAX_BYTES) return null;
        chunks.push(chunk.subarray(0, count));
      }
      const raw = Buffer.concat(chunks, total);
      if (raw.length === 0) {
        return null;
      }
      const argv = raw.toString("utf8").split("\0");
      if (argv.at(-1) === "") {
        argv.pop();
      }
      return argv.length > 0 && argv.every((argument) => argument.length > 0) ? argv : null;
    } finally {
      closeSync(descriptor);
    }
  } catch {
    // A process that cannot be inspected is not safe to terminate.
    return null;
  }
}

export function isSafeBrokerPid(
  pid: number,
  health: Pick<BrokerHealthCheck, "reachable" | "brokerPid">,
  expectedBrokerPath: string = BROKER_ENTRYPOINT,
): boolean {
  if (pid === process.pid || !health.reachable) {
    return false;
  }
  // New brokers identify themselves in health. This prevents a stale PID file
  // from ever causing an unrelated process to be terminated.
  if (health.brokerPid !== undefined && health.brokerPid !== pid) {
    return false;
  }
  const argv = readBrokerProcessArgv(pid);
  return argv !== null && isBrokerProcessArgv(argv, expectedBrokerPath);
}

async function replaceIncompatibleBroker(health: BrokerHealthCheck): Promise<void> {
  const pid = readTrustedBrokerPid();
  if (pid === null || !isSafeBrokerPid(pid, health)) {
    throw new Error("Cannot safely replace incompatible intercom broker: trusted broker PID could not be verified");
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (code !== "ESRCH") {
      throw new Error(`Failed to terminate incompatible intercom broker (pid ${pid})`, { cause: error });
    }
  }

  const timeoutMs = 5000;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const current = await checkBrokerHealth();
    if (!current.reachable) {
      return;
    }
    await sleep(100);
  }
  throw new Error("Incompatible intercom broker did not release its socket after termination");
}

function acquireSpawnLock(): boolean {
  const maxRetries = 5;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      createRuntimeFile(BROKER_SPAWN_LOCK, `${process.pid}\n${Date.now()}\n`, { mode: INTERCOM_RUNTIME_FILE_MODE });
      restrictIntercomRuntimeFile(BROKER_SPAWN_LOCK);
      return true;
    } catch (error) {
      if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      if (isSpawnLockStale()) {
        try {
          removeRuntimeFile(BROKER_SPAWN_LOCK);
        } catch {
          // If we can't delete the stale lock, retry a few times before giving up
        }
        continue;
      }
      return false;
    }
  }
  return false;
}

function isSpawnLockStale(): boolean {
  try {
    const [pidLine = "", createdAtLine = "0"] = readRuntimeFile(BROKER_SPAWN_LOCK).trim().split("\n");
    const pid = Number.parseInt(pidLine, 10);
    const createdAt = Number.parseInt(createdAtLine, 10);
    const ageMs = Date.now() - createdAt;

    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        // EPERM means the process exists but cannot be probed (common on
        // Windows under a different user); only ESRCH proves it is gone.
        const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
        if (code === "EPERM") {
          return false;
        }
        if (code === "ESRCH") {
          return true;
        }
        // Unknown probe errors are fail-closed while the lock is young, then
        // the age limit below permits recovery from malformed/stuck locks.
      }
    }

    return !Number.isSafeInteger(createdAt) || ageMs > 10_000;
  } catch {
    // Unreadable lock contents are treated as stale so a new broker can start.
    return true;
  }
}

function releaseSpawnLock(): void {
  try {
    removeRuntimeFile(BROKER_SPAWN_LOCK);
  } catch {
    // Another cleanup path may already have removed the lock.
  }
}

async function waitForBroker(timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if ((await checkBrokerHealth()).compatible) {
      return;
    }
    await sleep(100);
  }
  throw new Error("Broker failed to start within timeout");
}
