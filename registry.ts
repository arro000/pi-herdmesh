import path from "node:path";
import type { AgentState, ManagedAgent } from "./types.js";
import type { AgentOperation, CompletionReport, OperationStatus } from "./lifecycle.js";
import { atomicWriteFile, backupRegularFile, ensurePrivateDirectory, isUnsafeRuntimePath, readRegularFile, withFileLock } from "./durable-store.js";

const STATES = new Set<AgentState>(["starting", "idle", "working", "blocked", "closing", "done", "failed", "interrupted", "unknown"]);
const OPERATION_KINDS = new Set(["spawn", "send", "resume", "ask"]);
const OPERATION_STATUSES = new Set(["active", "completed", "blocked", "failed", "interrupted"]);
// Persistent workers remain in the registry for reuse, while ephemeral rows
// are removed at settlement. Keep a hard ceiling for stale/legacy rows so a
// long-lived project cannot grow its registry without bound. This is above
// the maximum 128-worker batch and preserves all active generations first.
export const MAX_REGISTRY_ENTRIES = 256;
export const REGISTRY_SCHEMA_VERSION = 1;
interface RegistryStore { schemaVersion: 1; agents: ManagedAgent[] }
type RegistryFormat = "current" | "legacy" | "corrupt" | "future" | "missing";
interface RegistryRead { agents: ManagedAgent[]; format: RegistryFormat; futureVersion?: number }

/**
 * Conditions evaluated while holding the registry lock.  Callers should pass
 * the operation generation they observed before an await; omitting a
 * condition means that field is deliberately unconstrained, while `null`
 * means the field must be absent.  Identity fields prevent a stale pane/name
 * snapshot from being applied to a replacement row.
 */
export interface AgentRegistryExpectation {
  operationId?: string | null;
  operationStatus?: OperationStatus | null;
  state?: AgentState | AgentState[];
  interruptReservation?: string | null;
  sendReservation?: string | null;
  name?: string;
  paneId?: string;
}

function matchesExpectation(agent: ManagedAgent, expected: AgentRegistryExpectation): boolean {
  if (expected.operationId !== undefined && (agent.activeOperation?.operationId ?? null) !== expected.operationId) return false;
  if (expected.operationStatus !== undefined && (agent.activeOperation?.status ?? null) !== expected.operationStatus) return false;
  if (expected.state !== undefined) {
    const states = Array.isArray(expected.state) ? expected.state : [expected.state];
    if (!states.includes(agent.state)) return false;
  }
  if (expected.interruptReservation !== undefined && (agent.interruptReservation ?? null) !== expected.interruptReservation) return false;
  if (expected.sendReservation !== undefined && (agent.sendReservation ?? null) !== expected.sendReservation) return false;
  if (expected.name !== undefined && agent.name !== expected.name) return false;
  if (expected.paneId !== undefined && agent.paneId !== expected.paneId) return false;
  return true;
}

export function registryPath(cwd: string): string {
  return path.join(cwd, ".pi", "runtime", "herdr-agents.json");
}

function backupPath(file: string): string { return `${file}.bak`; }

function isManagedAgent(value: unknown): value is ManagedAgent {
  if (!value || typeof value !== "object") return false;
  const agent = value as Partial<ManagedAgent>;
  const operation = agent.activeOperation;
  const validOperation = operation === undefined || (typeof operation === "object" && operation !== null
    && typeof operation.operationId === "string" && typeof operation.kind === "string" && OPERATION_KINDS.has(operation.kind)
    && typeof operation.prompt === "string" && (operation.task === undefined || typeof operation.task === "string") && typeof operation.startedAt === "string"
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

function parseRegistry(value: unknown): RegistryRead {
  // 0.2.x wrote a bare array. Keep accepting it indefinitely and upgrade it
  // only when the next explicit registry write takes place.
  if (Array.isArray(value)) return { agents: value.filter(isManagedAgent), format: "legacy" };
  if (!value || typeof value !== "object") return { agents: [], format: "corrupt" };
  const document = value as { schemaVersion?: unknown; agents?: unknown; version?: unknown };
  const hasSchemaVersion = Object.prototype.hasOwnProperty.call(document, "schemaVersion");
  const version = hasSchemaVersion ? document.schemaVersion : document.version;
  // A missing/zero version envelope, and the old `version: 1` envelope, are
  // older known representations. The payload is validated before migration.
  if (!hasSchemaVersion && (version === undefined || version === 0 || version === 1)) {
    return Array.isArray(document.agents) ? { agents: document.agents.filter(isManagedAgent), format: "legacy" } : { agents: [], format: "corrupt" };
  }
  if (version === 0) {
    return Array.isArray(document.agents) ? { agents: document.agents.filter(isManagedAgent), format: "legacy" } : { agents: [], format: "corrupt" };
  }
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) return { agents: [], format: "corrupt" };
  if (version > REGISTRY_SCHEMA_VERSION) return { agents: [], format: "future", futureVersion: version };
  if (hasSchemaVersion && version === REGISTRY_SCHEMA_VERSION && Array.isArray(document.agents)) {
    return { agents: document.agents.filter(isManagedAgent), format: "current" };
  }
  return { agents: [], format: "corrupt" };
}

function readRegistryDocument(file: string): RegistryRead {
  let primary: RegistryRead;
  try {
    primary = parseRegistry(JSON.parse(readRegularFile(file)));
  } catch (error) {
    if (isUnsafeRuntimePath(error)) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { agents: [], format: "missing" };
    primary = { agents: [], format: "corrupt" };
  }
  if (primary.format !== "corrupt") return primary;
  // A failed parse must not make a previously migrated registry disappear.
  // Recover from the first preserved backup when it is itself understood.
  try {
    const backup = parseRegistry(JSON.parse(readRegularFile(backupPath(file))));
    if (backup.format === "current" || backup.format === "legacy") return backup;
  } catch (error) {
    if (isUnsafeRuntimePath(error)) throw error;
    // Missing/corrupt backups are ignored; the next write will preserve the
    // primary bytes before replacing them.
  }
  return primary;
}

/** Read valid registry rows; legacy arrays remain supported. */
export function readRegistry(cwd: string): ManagedAgent[] {
  return readRegistryDocument(registryPath(cwd)).agents;
}

function boundedAgents(agents: ManagedAgent[]): ManagedAgent[] {
  if (agents.length <= MAX_REGISTRY_ENTRIES) return agents;
  const active = agents.filter((entry) =>
    ["starting", "working", "blocked", "closing", "unknown"].includes(entry.state)
    || entry.activeOperation?.status === "active",
  );
  const terminal = agents.filter((entry) => !active.includes(entry));
  const newestFirst = (left: ManagedAgent, right: ManagedAgent) =>
    Date.parse(right.updatedAt ?? right.completedAt ?? right.createdAt)
    - Date.parse(left.updatedAt ?? left.completedAt ?? left.createdAt);
  // Keep active rows even when malformed legacy data exceeds the normal
  // ceiling; only the oldest active generations are dropped as a last resort.
  return [...active.sort(newestFirst), ...terminal.sort(newestFirst)].slice(0, MAX_REGISTRY_ENTRIES);
}

function prepareRegistryDirectory(cwd: string): void {
  const projectDir = path.resolve(cwd);
  // Check both components: accepting a symlinked `.pi` would still redirect
  // writes even when the final `runtime` directory itself is ordinary.
  ensurePrivateDirectory(path.join(projectDir, ".pi"));
  ensurePrivateDirectory(path.join(projectDir, ".pi", "runtime"));
}

function writeUnlocked(file: string, agents: ManagedAgent[]): void {
  const envelope: RegistryStore = { schemaVersion: REGISTRY_SCHEMA_VERSION, agents: boundedAgents(agents) };
  atomicWriteFile(file, `${JSON.stringify(envelope, null, 2)}\n`);
}

function preserveBeforeMigration(file: string, format: RegistryFormat): void {
  if (format !== "current" && format !== "missing") backupRegularFile(file, backupPath(file));
}

/** Explicitly upgrade a legacy registry (or recover a corrupt one) in place. */
export function migrateRegistry(cwd: string): ManagedAgent[] {
  const file = registryPath(cwd);
  prepareRegistryDirectory(cwd);
  return withFileLock(file, () => {
    const current = readRegistryDocument(file);
    if (current.format === "future") throw new Error(`Unsupported registry schema version ${current.futureVersion}; refusing to overwrite ${file}`);
    preserveBeforeMigration(file, current.format);
    const migrated = boundedAgents(current.agents);
    writeUnlocked(file, migrated);
    return migrated;
  }, { busyMessage: "Herdmesh registry is busy" });
}

/**
 * Atomically claim a new operation generation. The expected operation id is
 * compared while holding the registry lock, so a stale live-agent snapshot
 * can never overwrite a concurrent ask/resume/send.
 */
export function claimOperation(
  cwd: string,
  agentId: string,
  operation: AgentOperation,
  options: { expectedOperationId?: string; states?: AgentState[] } = {},
): ManagedAgent | undefined {
  let claimed: ManagedAgent | undefined;
  updateRegistry(cwd, (agents) => agents.map((entry) => {
    if (entry.id !== agentId) return entry;
    const currentId = entry.activeOperation?.operationId;
    const expected = options.expectedOperationId;
    const allowedState = !options.states || options.states.includes(entry.state);
    // An omitted expected id means the caller observed no generation. It is
    // therefore only valid while the registry still has no generation.
    if (!allowedState || currentId !== expected || entry.activeOperation?.status === "active" || entry.interruptReservation || entry.sendReservation) return entry;
    claimed = { ...entry, state: "working", activeOperation: operation, submittedReport: undefined, updatedAt: new Date().toISOString() };
    return claimed;
  }));
  return claimed;
}

/** Reserve an active generation before an interrupt performs an awaited I/O. */
export function reserveInterrupt(cwd: string, agentId: string, operationId: string): ManagedAgent | undefined {
  let reserved: ManagedAgent | undefined;
  updateRegistry(cwd, (agents) => agents.map((entry) => {
    // Initial task delivery is deferred while a peerGroup waits for its
    // readiness barrier; an interrupt must not reserve that inert generation.
    if (entry.id !== agentId || entry.state === "starting" || entry.activeOperation?.operationId !== operationId || entry.activeOperation.status !== "active" || entry.interruptReservation || entry.sendReservation) return entry;
    reserved = { ...entry, interruptReservation: operationId, updatedAt: new Date().toISOString() };
    return reserved;
  }));
  return reserved;
}

/**
 * Reserve a working generation before delivering a non-blocking steering
 * prompt. Unlike an operation claim, this preserves activeOperation while
 * preventing interrupt/close from racing the awaited prompt delivery.
 */
export function reserveSend(cwd: string, agentId: string, operationId: string | null, reservation: string): ManagedAgent | undefined {
  let reserved: ManagedAgent | undefined;
  updateRegistry(cwd, (agents) => agents.map((entry) => {
    // A starting row represents a pane whose initial task is intentionally
    // deferred (for example, behind the peerGroup Intercom barrier). It must
    // never be made reachable by a steering prompt before that launch barrier
    // commits the generation to working.
    if (entry.id !== agentId || entry.state === "starting"
      || (entry.activeOperation?.operationId ?? null) !== operationId
      || entry.interruptReservation || entry.sendReservation) return entry;
    reserved = { ...entry, sendReservation: reservation, updatedAt: new Date().toISOString() };
    return reserved;
  }));
  return reserved;
}

/** Release only the exact steering reservation after prompt delivery. */
export function releaseSend(cwd: string, agentId: string, operationId: string | null, reservation: string): ManagedAgent | undefined {
  let released: ManagedAgent | undefined;
  updateRegistry(cwd, (agents) => agents.map((entry) => {
    if (entry.id !== agentId || (entry.activeOperation?.operationId ?? null) !== operationId || entry.sendReservation !== reservation) return entry;
    released = { ...entry, sendReservation: undefined, updatedAt: new Date().toISOString() };
    return released;
  }));
  return released;
}

/** Finalize only the generation reserved by reserveInterrupt. */
export function finalizeInterrupt(cwd: string, agentId: string, operationId: string, report: CompletionReport): ManagedAgent | undefined {
  let finalized: ManagedAgent | undefined;
  updateRegistry(cwd, (agents) => agents.map((entry) => {
    if (entry.id !== agentId || entry.activeOperation?.operationId !== operationId || entry.activeOperation.status !== "active" || entry.interruptReservation !== operationId || entry.sendReservation) return entry;
    finalized = { ...entry, state: "interrupted", activeOperation: { ...entry.activeOperation, status: "interrupted", completedAt: new Date().toISOString() }, completionReport: report, completedAt: new Date().toISOString(), interruptReservation: undefined, updatedAt: new Date().toISOString() };
    return finalized;
  }));
  return finalized;
}

/** Release an interrupt reservation after a failed ESC and return the active entry. */
export function releaseInterrupt(cwd: string, agentId: string, operationId: string): ManagedAgent | undefined {
  let released: ManagedAgent | undefined;
  updateRegistry(cwd, (agents) => agents.map((entry) => {
    if (entry.id !== agentId || entry.activeOperation?.operationId !== operationId || entry.interruptReservation !== operationId || entry.sendReservation) return entry;
    released = { ...entry, interruptReservation: undefined, updatedAt: new Date().toISOString() };
    return released;
  }));
  return released;
}

/**
 * Atomically patch one exact registry generation.  This is the only safe
 * primitive for lifecycle writes that follow an awaited Herdr/Intercom call.
 */
export function patchAgent(
  cwd: string,
  agentId: string,
  expected: AgentRegistryExpectation,
  patch: Partial<ManagedAgent>,
): ManagedAgent | undefined {
  let updated: ManagedAgent | undefined;
  updateRegistry(cwd, (agents) => agents.map((entry) => {
    if (entry.id !== agentId || !matchesExpectation(entry, expected)) return entry;
    updated = { ...entry, ...patch, updatedAt: new Date().toISOString() };
    return updated;
  }));
  return updated;
}

/** Atomically run an update against one exact generation. */
export function updateAgent(
  cwd: string,
  agentId: string,
  expected: AgentRegistryExpectation,
  update: (agent: ManagedAgent) => ManagedAgent,
): ManagedAgent | undefined {
  let updated: ManagedAgent | undefined;
  updateRegistry(cwd, (agents) => agents.map((entry) => {
    if (entry.id !== agentId || !matchesExpectation(entry, expected)) return entry;
    updated = { ...update(entry), updatedAt: new Date().toISOString() };
    return updated;
  }));
  return updated;
}

/** Atomically remove one exact generation, preserving replacements. */
export function removeAgent(cwd: string, agentId: string, expected: AgentRegistryExpectation): boolean {
  let removed = false;
  updateRegistry(cwd, (agents) => agents.filter((entry) => {
    if (entry.id !== agentId || !matchesExpectation(entry, expected)) return true;
    removed = true;
    return false;
  }));
  return removed;
}

/** Write atomically and serialize updates across parent and child Pi processes. */
export function writeRegistry(cwd: string, agents: ManagedAgent[]): void {
  const file = registryPath(cwd);
  prepareRegistryDirectory(cwd);
  withFileLock(file, () => {
    const current = readRegistryDocument(file);
    if (current.format === "future") throw new Error(`Unsupported registry schema version ${current.futureVersion}; refusing to overwrite ${file}`);
    preserveBeforeMigration(file, current.format);
    writeUnlocked(file, agents.filter(isManagedAgent));
  }, { busyMessage: "Herdmesh registry is busy" });
}

export function updateRegistry(cwd: string, update: (agents: ManagedAgent[]) => ManagedAgent[]): ManagedAgent[] {
  const file = registryPath(cwd);
  prepareRegistryDirectory(cwd);
  return withFileLock(file, () => {
    const current = readRegistryDocument(file);
    if (current.format === "future") throw new Error(`Unsupported registry schema version ${current.futureVersion}; refusing to overwrite ${file}`);
    const next = update(current.agents).filter(isManagedAgent);
    preserveBeforeMigration(file, current.format);
    writeUnlocked(file, next);
    return next;
  }, { busyMessage: "Herdmesh registry is busy" });
}
