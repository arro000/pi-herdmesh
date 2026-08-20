import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
interface Store { version: 1; results: CompletionResult[] }

const FILE_SIZE = 1024 * 1024;
const MAX_RESULTS = 200;
const RETENTION = 7 * 24 * 60 * 60 * 1000;
const WAIT = 2000;
const STALE = 30000;
const cell = new Int32Array(new SharedArrayBuffer(4));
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
function readStore(file: string): Store {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Store>;
    if (parsed.version !== 1 || !Array.isArray(parsed.results)) return { version: 1, results: [] };
    return { version: 1, results: parsed.results.filter(valid) };
  } catch { return { version: 1, results: [] }; }
}
/** Read valid, non-expired records; absent or corrupt files are treated as empty. */
export function readResults(cwd: string): CompletionResult[] {
  const now = Date.now();
  return readStore(resultStorePath(cwd)).results.filter((result) => Date.parse(result.expiresAt) > now);
}

function alive(pid: unknown): boolean {
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return false;
  try { process.kill(pid as number, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}
function staleLockCanBeRemoved(lockFile: string): boolean {
  if (Date.now() - fs.statSync(lockFile).mtimeMs <= STALE) return false;
  try {
    return !alive((JSON.parse(fs.readFileSync(lockFile, "utf8")) as { pid?: unknown }).pid);
  } catch {
    return true;
  }
}
function lock<T>(file: string, fn: () => T): T {
  const lockFile = `${file}.lock`, token = randomUUID(), deadline = Date.now() + WAIT;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, createdAt: new Date().toISOString() }));
    } catch (e) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} fd = undefined; try { fs.unlinkSync(lockFile); } catch {} throw e; }
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try { if (staleLockCanBeRemoved(lockFile)) fs.unlinkSync(lockFile); } catch {}
      if (Date.now() >= deadline) throw new Error("Herdmesh result store is busy");
      Atomics.wait(cell, 0, 0, 10);
    }
  }
  try { return fn(); } finally {
    try { fs.closeSync(fd); } catch {}
    try { if ((JSON.parse(fs.readFileSync(lockFile, "utf8")) as {token?: string}).token === token) fs.unlinkSync(lockFile); } catch {}
  }
}
function write(file: string, results: CompletionResult[]): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try { fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, results }, null, 2)}\n`, { mode: 0o600 }); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, file); fs.chmodSync(file, 0o600); }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}
function prune(results: CompletionResult[]): CompletionResult[] {
  const now = Date.now();
  let out = results.filter((r) => Date.parse(r.expiresAt) > now).sort((a, b) => Date.parse(a.completedAt) - Date.parse(b.completedAt));
  while (out.length > MAX_RESULTS || Buffer.byteLength(JSON.stringify({ version: 1, results: out })) > FILE_SIZE) out.shift();
  return out;
}
/** Atomically commit a terminal result. Existing operation IDs are idempotent. */
export function commitResult(cwd: string, input: CompletionResultInput): CompletionResult {
  const file = resultStorePath(cwd); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return lock(file, () => {
    const store = readStore(file); const prior = store.results.find((r) => r.operationId === input.operationId);
    if (prior) return prior;
    const completedAt = input.completedAt ?? new Date().toISOString();
    const result: CompletionResult = { ...input, completedAt, expiresAt: input.expiresAt ?? new Date(Date.parse(completedAt) + RETENTION).toISOString(), delivery: input.delivery ?? "pending" };
    write(file, prune([...store.results, result])); return result;
  });
}
export type ResultQuery = string | { operationId?: string; agentId?: string; agentName?: string; paneId?: string };
/** Find by operation ID, or the newest result matching an agent/pane target. */
export function findResult(cwd: string, query?: ResultQuery): CompletionResult | undefined {
  const rows = readResults(cwd); if (!query) return rows.sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))[0];
  if (typeof query === "string") return rows.find((r) => r.operationId === query) ?? rows.filter((r) => r.agentId === query || r.agentName === query || r.paneId === query).sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))[0];
  return rows.filter((r) => Object.entries(query).every(([k, v]) => !v || (r as any)[k] === v)).sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))[0];
}
/** Compare-and-set delivery state; returns false when the operation/state does not match. */
export function transitionDelivery(cwd: string, operationId: string, expected: DeliveryState, next: DeliveryState): boolean {
  const file = resultStorePath(cwd); fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return lock(file, () => { const store = readStore(file); const row = store.results.find((r) => r.operationId === operationId); if (!row || row.delivery !== expected) return false; row.delivery = next; write(file, prune(store.results)); return true; });
}
