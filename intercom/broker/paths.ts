import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  ensureRuntimeDirectory,
  readRuntimeFile,
  validateRuntimeDirectory,
} from "./safe-files.ts";

export const INTERCOM_DIR_MODE = 0o700;
export const INTERCOM_RUNTIME_FILE_MODE = 0o600;
export const INTERCOM_TCP_HOST = "127.0.0.1";
export const INTERCOM_PROTOCOL_NAME = "pi-intercom";
export const INTERCOM_PROTOCOL_VERSION = 1;
// Bump when the running broker implementation changes in a way that requires
// existing broker processes to be replaced. This is intentionally separate
// from the wire protocol version: ordinary messages remain wire-compatible.
export const INTERCOM_BROKER_REVISION = 2;
export const INTERCOM_BROKER_CAPABILITY = `broker-revision-${INTERCOM_BROKER_REVISION}`;

export interface BrokerTcpEndpoint {
  transport: "tcp";
  host: string;
  port: number;
  stateId?: string;
}

export type BrokerConnectTarget = string | BrokerTcpEndpoint;

function sanitizePipeSegment(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase() || "default";
}

export function getAgentDirPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
  cwd: string = process.cwd(),
): string {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) {
    return join(homeDir, ".pi/agent");
  }

  return isAbsolute(configured) ? configured : resolve(cwd, configured);
}

export function getIntercomDirPath(agentDir: string = getAgentDirPath()): string {
  return join(agentDir, "intercom");
}

export function shouldUseWindowsTcpTransport(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== "win32") {
    return false;
  }

  const transport = env.PI_INTERCOM_TRANSPORT?.trim().toLowerCase();
  if (transport === "tcp") {
    return true;
  }

  const legacyOptIn = env.PI_INTERCOM_TCP?.trim().toLowerCase();
  return legacyOptIn === "1" || legacyOptIn === "true";
}

export function getBrokerPortFilePath(intercomDir: string = getIntercomDirPath()): string {
  return join(intercomDir, "broker.port.json");
}

export function getBrokerSocketPath(
  platform: NodeJS.Platform = process.platform,
  agentDir: string = getAgentDirPath(),
): string {
  if (platform === "win32") {
    return `\\\\.\\pipe\\pi-intercom-${sanitizePipeSegment(agentDir)}`;
  }

  return join(getIntercomDirPath(agentDir), "broker.sock");
}

export function getBrokerConnectTarget(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  intercomDir: string = getIntercomDirPath(getAgentDirPath(env)),
): BrokerConnectTarget {
  if (shouldUseWindowsTcpTransport(platform, env)) {
    const endpointFile = getBrokerPortFilePath(intercomDir);
    const raw = readRuntimeFile(endpointFile);
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Invalid intercom TCP endpoint at ${endpointFile}: expected a JSON object`);
    }
    const endpoint = parsed as Record<string, unknown>;
    if (
      endpoint.transport !== "tcp"
      || endpoint.host !== INTERCOM_TCP_HOST
      || typeof endpoint.port !== "number"
      || !Number.isSafeInteger(endpoint.port)
      || endpoint.port <= 0
      || endpoint.port > 65535
      || typeof endpoint.stateId !== "string"
      || endpoint.stateId.length === 0
    ) {
      throw new Error(`Invalid intercom TCP endpoint at ${endpointFile}`);
    }
    return { transport: "tcp", host: endpoint.host, port: endpoint.port, stateId: endpoint.stateId };
  }

  return getBrokerSocketPath(platform, getAgentDirPath(env));
}

export function getBrokerListenTarget(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): BrokerConnectTarget {
  if (shouldUseWindowsTcpTransport(platform, env)) {
    return { transport: "tcp", host: INTERCOM_TCP_HOST, port: 0 };
  }

  return getBrokerSocketPath(platform, getAgentDirPath(env));
}

export function ensureIntercomRuntimeDir(
  intercomDir: string = getIntercomDirPath(),
  platform: NodeJS.Platform = process.platform,
): void {
  try {
    ensureRuntimeDirectory(intercomDir, platform);
  } catch (error) {
    if (error instanceof Error && /non-private runtime directory/.test(error.message)) {
      const wrapped = new Error(error.message.replace("non-private runtime directory", "non-private intercom runtime directory"), { cause: error });
      (wrapped as NodeJS.ErrnoException).code = (error as NodeJS.ErrnoException).code;
      throw wrapped;
    }
    throw error;
  }
}

export function restrictIntercomRuntimeFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
  allowSocket = false,
): void {
  // Validate the complete chain before touching permissions. chmod(path) can
  // follow a destination symlink, so use a descriptor with no-follow flags.
  validateRuntimeDirectory(resolve(filePath, ".."));
  const initial = lstatSync(filePath);
  if (initial.isSymbolicLink() || (!initial.isFile() && !(allowSocket && initial.isSocket?.()))) {
    throw new Error(`Refusing to restrict non-regular intercom runtime file '${filePath}'`);
  }
  // Unix sockets cannot be opened with O_RDONLY (ENXIO). lstat above still
  // rejects symlinks; chmod is the only portable permission operation for a
  // listening socket.
  if (allowSocket && initial.isSocket?.()) {
    if (platform !== "win32") chmodSync(filePath, INTERCOM_RUNTIME_FILE_MODE);
    return;
  }
  const descriptor = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() && !(allowSocket && stat.isSocket?.())) throw new Error(`Refusing to restrict non-regular intercom runtime file '${filePath}'`);
    if (platform !== "win32") fchmodSync(descriptor, INTERCOM_RUNTIME_FILE_MODE);
  } finally {
    closeSync(descriptor);
  }
}
