import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentState, ManagedAgent } from "./types.js";

const STATES = new Set<AgentState>(["starting", "idle", "working", "blocked", "closing", "done", "failed", "interrupted", "unknown"]);
const OPERATION_KINDS = new Set(["spawn", "send", "resume"]);
const OPERATION_STATUSES = new Set(["active", "completed", "blocked", "failed", "interrupted"]);
const LOCK_WAIT_MS = 2_000;
const STALE_LOCK_MS = 30_000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

export function registryPath(cwd: string): string {
  return path.join(cwd, ".pi", "runtime", "herdr-agents.json");
}

function isManagedAgent(value: unknown): value is ManagedAgent {
  if (!value || typeof value !== "object") return false;
  const agent = value as Partial<ManagedAgent>;
  const operation = agent.activeOperation;
  const validOperation = operation === undefined || (typeof operation === "object" && operation !== null
    && typeof operation.operationId === "string" && typeof operation.kind === "string" && OPERATION_KINDS.has(operation.kind)
    && typeof operation.prompt === "string" && typeof operation.task === "string" && typeof operation.startedAt === "string"
    && (operation.status === undefined || (typeof operation.status === "string" && OPERATION_STATUSES.has(operation.status))));
  return typeof agent.id === "string"
    && typeof agent.name === "string"
    && typeof agent.role === "string"
    && typeof agent.paneId === "string"
    && typeof agent.cwd === "string"
    && typeof agent.persistent === "boolean"
    && typeof agent.createdAt === "string"
    && typeof agent.state === "string"
    && STATES.has(agent.state as AgentState)
    && validOperation;
}

export function readRegistry(cwd: string): ManagedAgent[] {
  try {
    const value = JSON.parse(fs.readFileSync(registryPath(cwd), "utf8"));
    return Array.isArray(value) ? value.filter(isManagedAgent) : [];
  } catch {
    return [];
  }
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function staleLockCanBeRemoved(lock: string): boolean {
  if (Date.now() - fs.statSync(lock).mtimeMs <= STALE_LOCK_MS) return false;
  try {
    const owner = JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: unknown };
    return typeof owner.pid !== "number" || !processIsAlive(owner.pid);
  } catch {
    return true;
  }
}

function withRegistryLock<T>(file: string, operation: () => T): T {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  const token = randomUUID();
  let descriptor: number | undefined;
  while (descriptor === undefined) {
    try {
      const created = fs.openSync(lock, "wx", 0o600);
      try {
        fs.writeFileSync(created, JSON.stringify({ token, pid: process.pid, createdAt: new Date().toISOString() }));
        descriptor = created;
      } catch (error) {
        try { fs.closeSync(created); } catch { /* best effort */ }
        try { fs.unlinkSync(lock); } catch { /* best effort */ }
        throw error;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (staleLockCanBeRemoved(lock)) fs.unlinkSync(lock);
      } catch {
        // Another process released or replaced the lock.
      }
      if (Date.now() >= deadline) throw new Error("Herdmesh registry is busy");
      Atomics.wait(sleepCell, 0, 0, 10);
    }
  }
  try {
    return operation();
  } finally {
    try { fs.closeSync(descriptor); } catch { /* already closed */ }
    try {
      const owner = JSON.parse(fs.readFileSync(lock, "utf8")) as { token?: unknown };
      if (owner.token === token) fs.unlinkSync(lock);
    } catch { /* already released or replaced */ }
  }
}

function writeUnlocked(file: string, agents: ManagedAgent[]): void {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(agents, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* renamed or never created */ }
  }
}

/** Write atomically and serialize updates across parent and child Pi processes. */
export function writeRegistry(cwd: string, agents: ManagedAgent[]): void {
  const file = registryPath(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  withRegistryLock(file, () => writeUnlocked(file, agents.filter(isManagedAgent)));
}

export function updateRegistry(cwd: string, update: (agents: ManagedAgent[]) => ManagedAgent[]): ManagedAgent[] {
  const file = registryPath(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return withRegistryLock(file, () => {
    const next = update(readRegistry(cwd)).filter(isManagedAgent);
    writeUnlocked(file, next);
    return next;
  });
}
