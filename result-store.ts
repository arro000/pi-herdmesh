import path from "node:path";
import { atomicWriteFile, backupRegularFile, ensurePrivateDirectory, isUnsafeRuntimePath, readRegularFile, withFileLock } from "./durable-store.js";
import { isTerminalOutcome } from "./lifecycle.js";
import type { AgentOperation, CompletionOutcome, CompletionReport } from "./lifecycle.js";

export type DeliveryState = "pending" | "wait-suppressed" | "notified";
export interface CompletionResult {
  operationId: string; agentId: string; agentName: string; paneId: string;
  operation: AgentOperation; outcome: CompletionOutcome; report: CompletionReport;
  completedAt: string; expiresAt: string; delivery: DeliveryState;
  parentPaneId?: string; parentAgent?: string; persistent?: boolean;
}
export interface CompletionResultInput extends Omit<CompletionResult, "completedAt" | "expiresAt" | "delivery"> {
  completedAt?: string; expiresAt?: string; delivery?: DeliveryState;
}
export const RESULT_STORE_SCHEMA_VERSION = 1;
interface Store { schemaVersion: 1; /** Legacy alias retained for 0.2.x readers. */ version?: 1; results: CompletionResult[] }
type StoreFormat = "current" | "legacy" | "corrupt" | "future" | "missing";
interface StoreRead {
  results: CompletionResult[];
  format: StoreFormat;
  futureVersion?: number;
  /** Whether the source contained records discarded by validation. */
  invalidRecords?: boolean;
}

const FILE_SIZE = 1024 * 1024;
const MAX_RESULTS = 200;
const RETENTION = 7 * 24 * 60 * 60 * 1000;
const deliveries = new Set<DeliveryState>(["pending", "wait-suppressed", "notified"]);

/** Location of the versioned terminal-result store. */
export function resultStorePath(cwd: string): string { return path.join(cwd, ".pi", "runtime", "herdr-results.json"); }

function valid(value: unknown): value is CompletionResult {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<CompletionResult>;
  const operation = r.operation as Partial<AgentOperation> | undefined;
  const report = r.report as Partial<CompletionReport> | undefined;
  const reportShape = !!report && isTerminalOutcome(report.outcome)
    && Array.isArray(report.files) && Array.isArray(report.checks) && Array.isArray(report.risks) && typeof report.raw === "string";
  return [r.operationId, r.agentId, r.agentName, r.paneId, r.completedAt, r.expiresAt].every((x) => typeof x === "string")
    && isTerminalOutcome(r.outcome) && deliveries.has(r.delivery as DeliveryState)
    && !!operation && typeof operation.operationId === "string" && operation.operationId === r.operationId
    && reportShape;
}
function parseStore(value: unknown): StoreRead {
  // Bare result arrays were used by early/0.2.x builds. The legacy object
  // used `version: 1`; both are read and upgraded on the next write.
  if (Array.isArray(value)) {
    const results = value.filter(valid);
    return { results, format: "legacy", invalidRecords: results.length !== value.length };
  }
  if (!value || typeof value !== "object") return { results: [], format: "corrupt" };
  const document = value as { schemaVersion?: unknown; version?: unknown; results?: unknown };
  const hasSchemaVersion = Object.prototype.hasOwnProperty.call(document, "schemaVersion");
  const version = hasSchemaVersion ? document.schemaVersion : document.version;
  if (!hasSchemaVersion && (version === undefined || version === 0 || version === 1)) {
    if (!Array.isArray(document.results)) return { results: [], format: "corrupt" };
    const results = document.results.filter(valid);
    return { results, format: "legacy", invalidRecords: results.length !== document.results.length };
  }
  if (version === 0) {
    if (!Array.isArray(document.results)) return { results: [], format: "corrupt" };
    const results = document.results.filter(valid);
    return { results, format: "legacy", invalidRecords: results.length !== document.results.length };
  }
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) return { results: [], format: "corrupt" };
  if (version > RESULT_STORE_SCHEMA_VERSION) return { results: [], format: "future", futureVersion: version };
  if (hasSchemaVersion && version === RESULT_STORE_SCHEMA_VERSION && Array.isArray(document.results)) {
    const results = document.results.filter(valid);
    return { results, format: "current", invalidRecords: results.length !== document.results.length };
  }
  return { results: [], format: "corrupt" };
}

function backupPath(file: string): string { return `${file}.bak`; }

function readStore(file: string): StoreRead {
  let primary: StoreRead;
  try {
    primary = parseStore(JSON.parse(readRegularFile(file)));
  } catch (error) {
    if (isUnsafeRuntimePath(error)) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { results: [], format: "missing" };
    primary = { results: [], format: "corrupt" };
  }
  if (primary.format !== "corrupt") return primary;
  // Recover valid results from the preserved pre-migration file when the
  // primary was truncated or otherwise corrupted.
  try {
    const backup = parseStore(JSON.parse(readRegularFile(backupPath(file))));
    if (backup.format === "current" || backup.format === "legacy") return backup;
  } catch (error) {
    if (isUnsafeRuntimePath(error)) throw error;
  }
  return primary;
}

function preserveBeforeMigration(file: string, format: StoreFormat): void {
  if (format !== "current" && format !== "missing") backupRegularFile(file, backupPath(file));
}

/** Explicitly upgrade the result store while preserving a legacy/corrupt copy. */
export function migrateResultStore(cwd: string): CompletionResult[] {
  const projectDir = path.resolve(cwd);
  ensurePrivateDirectory(path.join(projectDir, ".pi"));
  ensurePrivateDirectory(path.join(projectDir, ".pi", "runtime"));
  const file = resultStorePath(cwd);
  return withFileLock(file, () => {
    const store = readStore(file);
    if (store.format === "future") throw new Error(`Unsupported result store schema version ${store.futureVersion}; refusing to overwrite ${file}`);
    preserveBeforeMigration(file, store.format);
    const migrated = prune(store.results);
    write(file, migrated);
    return migrated;
  }, { busyMessage: "Herdmesh result store is busy" });
}
/** Read valid, non-expired records without compacting or otherwise writing. */
export function readResultsReadOnly(cwd: string, now = Date.now()): CompletionResult[] {
  const store = readStore(resultStorePath(cwd));
  if (store.format === "future") return [];

  return store.results.filter((result) => Date.parse(result.expiresAt) > now);
}

/** Read valid, non-expired records; absent or corrupt files are treated as empty. */
export function readResults(cwd: string): CompletionResult[] {
  const file = resultStorePath(cwd);
  const now = Date.now();
  const store = readStore(file);
  // An unknown future schema is intentionally opaque. Never compact or
  // replace it: doing so could silently destroy records this version cannot
  // understand.
  if (store.format === "future") return [];
  const active = store.results.filter((result) => Date.parse(result.expiresAt) > now);
  // parseStore already tracks discarded records, avoiding a second bounded
  // read of potentially large durable state on every compaction check.
  const hasInvalidRecords = store.invalidRecords === true;

  // Expiry and validation are durable lifecycle boundaries, not only
  // read-time filters. A project that stops producing results must not retain
  // expired or malformed reports forever. Compaction is best-effort here:
  // reads remain non-blocking for a live writer, while the next commit also
  // compacts under its normal lock.
  if (active.length !== store.results.length || hasInvalidRecords) {
    try {
      withFileLock(file, () => {
        const current = readStore(file);
        if (current.format === "future") return;
        const retained = current.results.filter((result) => Date.parse(result.expiresAt) > Date.now());
        if (retained.length !== current.results.length || hasInvalidRecords) {
          preserveBeforeMigration(file, current.format);
          write(file, prune(retained));
        }
      }, { busyMessage: "Herdmesh result store is busy", waitMs: 25 });
    } catch {
      // A concurrent writer owns the lock; returning the filtered snapshot is
      // still correct and that writer will prune before its next commit.
    }
  }
  return active;
}

function serializedStore(results: CompletionResult[]): string {
  // Keep the old `version` alias while introducing the explicit schema name;
  // 0.2.x readers can therefore continue to inspect persisted results.
  return `${JSON.stringify({ schemaVersion: RESULT_STORE_SCHEMA_VERSION, version: RESULT_STORE_SCHEMA_VERSION, results })}\n`;
}
function write(file: string, results: CompletionResult[]): void {
  atomicWriteFile(file, serializedStore(results), { mode: 0o600, chmodAfterRename: true });
}
function prune(results: CompletionResult[]): CompletionResult[] {
  const now = Date.now();
  let out = results.filter((r) => Date.parse(r.expiresAt) > now).sort((a, b) => Date.parse(a.completedAt) - Date.parse(b.completedAt));
  while (out.length > MAX_RESULTS || Buffer.byteLength(serializedStore(out)) > FILE_SIZE) out.shift();
  return out;
}
/** Atomically commit a terminal result. Existing operation IDs are idempotent. */
export function commitResult(cwd: string, input: CompletionResultInput): CompletionResult {
  const projectDir = path.resolve(cwd);
  // Runtime state must not follow a project-controlled `.pi` or `runtime`
  // symlink, and existing directories need their mode repaired explicitly.
  ensurePrivateDirectory(path.join(projectDir, ".pi"));
  ensurePrivateDirectory(path.join(projectDir, ".pi", "runtime"));
  const file = resultStorePath(cwd);
  return withFileLock(file, () => {
    const store = readStore(file);
    if (store.format === "future") throw new Error(`Unsupported result store schema version ${store.futureVersion}; refusing to overwrite ${file}`);
    const prior = store.results.find((r) => r.operationId === input.operationId);
    if (prior) return prior;
    const completedAt = input.completedAt ?? new Date().toISOString();
    const result: CompletionResult = { ...input, completedAt, expiresAt: input.expiresAt ?? new Date(Date.parse(completedAt) + RETENTION).toISOString(), delivery: input.delivery ?? "pending" };
    const singleRecordBytes = Buffer.byteLength(serializedStore([result]));
    if (singleRecordBytes > FILE_SIZE) {
      throw new Error(`Herdmesh result '${result.operationId}' is too large to persist (${singleRecordBytes} > ${FILE_SIZE} bytes)`);
    }
    const next = prune([...store.results, result]);
    if (!next.some((entry) => entry.operationId === result.operationId)) {
      throw new Error(`Herdmesh result '${result.operationId}' could not be retained`);
    }
    preserveBeforeMigration(file, store.format);
    write(file, next); return result;
  }, { busyMessage: "Herdmesh result store is busy" });
}
export type ResultQuery = string | { operationId?: string; agentId?: string; agentName?: string; paneId?: string };
/** Find by operation ID (or unique ≥8-char prefix), or newest agent/pane target. */
export function findResult(cwd: string, query?: ResultQuery): CompletionResult | undefined {
  const rows = readResults(cwd); if (!query) return rows.sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))[0];
  if (typeof query === "string") {
    const exact = rows.find((r) => r.operationId === query);
    if (exact) return exact;
    if (query.length >= 8) {
      const prefixes = rows.filter((r) => r.operationId.startsWith(query));
      if (prefixes.length === 1) return prefixes[0];
    }
    return rows.filter((r) => r.agentId === query || r.agentName === query || r.paneId === query).sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))[0];
  }
  return rows.filter((r) => Object.entries(query).every(([k, v]) => !v || (r as any)[k] === v)).sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))[0];
}
/** Compare-and-set delivery state; returns false when the operation/state does not match. */
export function transitionDelivery(cwd: string, operationId: string, expected: DeliveryState, next: DeliveryState): boolean {
  const projectDir = path.resolve(cwd);
  ensurePrivateDirectory(path.join(projectDir, ".pi"));
  ensurePrivateDirectory(path.join(projectDir, ".pi", "runtime"));
  const file = resultStorePath(cwd);
  return withFileLock(file, () => {
    const store = readStore(file);
    if (store.format === "future") throw new Error(`Unsupported result store schema version ${store.futureVersion}; refusing to overwrite ${file}`);
    const row = store.results.find((r) => r.operationId === operationId);
    if (!row || row.delivery !== expected) return false;
    row.delivery = next;
    preserveBeforeMigration(file, store.format);
    write(file, prune(store.results));
    return true;
  }, { busyMessage: "Herdmesh result store is busy" });
}
