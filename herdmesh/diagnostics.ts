import fs from "node:fs";
import { assertSafeRegularFile } from "./durable-store.js";
import { readRegistry, registryPath } from "./registry.js";
import { readResultsReadOnly, resultStorePath } from "./result-store.js";
import type { CompletionOutcome, OperationStatus } from "./lifecycle.js";
import type { AgentState, ManagedAgent } from "./types.js";
import type { DeliveryState } from "./result-store.js";
import { clipUtf8, utf8Bytes } from "./output-bounds.js";

/** Version of the intentionally redacted, aggregate-only diagnostics shape. */
export const DIAGNOSTICS_SCHEMA_VERSION = 1;
export const MAX_DIAGNOSTICS_BYTES = 16 * 1024;

const STATES: AgentState[] = ["starting", "idle", "working", "blocked", "closing", "done", "failed", "interrupted", "unknown"];
const OUTCOMES: CompletionOutcome[] = ["completed", "blocked", "failed", "interrupted"];
const DELIVERIES: DeliveryState[] = ["pending", "wait-suppressed", "notified"];
const OPERATION_STATUSES: OperationStatus[] = ["active", "completed", "blocked", "failed", "interrupted"];
const MAX_INTERCOM_STATUSES = 16;

export interface DiagnosticsIntercomInput {
  /** False means that the optional Intercom lookup was unavailable. */
  available?: boolean;
  /** Status values are reduced to counts; identities are never retained. */
  statuses?: readonly (string | undefined)[];
  /** Allows callers to provide a count when status values are not exposed. */
  count?: number;
}

export interface DiagnosticsOptions {
  cwd: string;
  /** Live in-memory counts supplied by the extension owner. */
  monitorCount?: number;
  waiterCount?: number;
  now?: number;
  intercom?: DiagnosticsIntercomInput;
}

export interface DiagnosticsFileSize {
  present: boolean;
  bytes: number;
}

export interface DiagnosticsSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  registry: {
    count: number;
    byState: Record<AgentState, number>;
    byPersistence: { persistent: number; ephemeral: number };
    activeOperations: number;
    byOperationStatus: Record<OperationStatus, number>;
    reservations: { total: number; interrupt: number; send: number };
    oldestAgeMs?: number;
    newestAgeMs?: number;
    file: DiagnosticsFileSize;
  };
  results: {
    count: number;
    byOutcome: Record<CompletionOutcome, number>;
    byDelivery: Record<DeliveryState, number>;
    oldestAgeMs?: number;
    newestAgeMs?: number;
    file: DiagnosticsFileSize;
  };
  runtime: {
    monitors: number;
    waiters: number;
  };
  intercom?: {
    available: boolean;
    count: number;
    byStatus?: Record<string, number>;
  };
}

function counts<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
}

function boundedCount(value: number | undefined): number {
  return Number.isFinite(value) && value !== undefined ? Math.max(0, Math.floor(value)) : 0;
}

function ageRange(values: readonly string[], now: number): { oldestAgeMs?: number; newestAgeMs?: number } {
  const ages = values.map((value) => Date.parse(value)).filter(Number.isFinite).map((time) => Math.max(0, now - time));
  if (!ages.length) return {};
  return { oldestAgeMs: Math.max(...ages), newestAgeMs: Math.min(...ages) };
}

function fileSize(file: string): DiagnosticsFileSize {
  try {
    // Diagnostics must remain read-only. In particular, do not call a durable
    // store reader which compacts expired data as a side effect.
    assertSafeRegularFile(file);
    const stat = fs.lstatSync(file);
    return stat.isFile() ? { present: true, bytes: stat.size } : { present: false, bytes: 0 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { present: false, bytes: 0 };
    throw error;
  }
}

function intercomSnapshot(input: DiagnosticsIntercomInput | undefined): DiagnosticsSnapshot["intercom"] {
  if (!input) return undefined;
  const statuses = input.statuses ?? [];
  const total = boundedCount(input.count ?? statuses.length);
  const byStatus: Record<string, number> = {};
  for (const value of statuses) {
    const status = typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u.test(value) ? value : "unknown";
    if (byStatus[status] === undefined && Object.keys(byStatus).length >= MAX_INTERCOM_STATUSES) {
      byStatus.unknown = (byStatus.unknown ?? 0) + 1;
    } else {
      byStatus[status] = (byStatus[status] ?? 0) + 1;
    }
  }
  return { available: input.available !== false, count: total, ...(Object.keys(byStatus).length ? { byStatus } : {}) };
}

/**
 * Build an aggregate-only snapshot. This function performs no writes and does
 * not include worker names, IDs, paths, tasks, prompts, reports, or messages.
 */
export function collectDiagnostics(options: DiagnosticsOptions): DiagnosticsSnapshot {
  const now = options.now ?? Date.now();
  const agents = readRegistry(options.cwd);
  const results = readResultsReadOnly(options.cwd, now);
  const byState = counts(STATES);
  const byOperationStatus = counts(OPERATION_STATUSES);
  const byOutcome = counts(OUTCOMES);
  const byDelivery = counts(DELIVERIES);
  let persistent = 0;
  let activeOperations = 0;
  let interrupt = 0;
  let send = 0;
  for (const agent of agents) {
    byState[agent.state] = (byState[agent.state] ?? 0) + 1;
    if (agent.persistent) persistent++;
    const status = agent.activeOperation?.status;
    if (status) {
      byOperationStatus[status] = (byOperationStatus[status] ?? 0) + 1;
      if (status === "active") activeOperations++;
    }
    if (agent.interruptReservation) interrupt++;
    if (agent.sendReservation) send++;
  }
  const ephemeral = agents.length - persistent;
  for (const result of results) {
    byOutcome[result.outcome] = (byOutcome[result.outcome] ?? 0) + 1;
    byDelivery[result.delivery] = (byDelivery[result.delivery] ?? 0) + 1;
  }
  const registryTimes = agents.map((agent: ManagedAgent) => agent.createdAt);
  const resultTimes = results.map((result) => result.completedAt);
  const intercom = intercomSnapshot(options.intercom);
  return {
    schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
    generatedAt: new Date(now).toISOString(),
    registry: {
      count: agents.length,
      byState,
      byPersistence: { persistent, ephemeral },
      activeOperations,
      byOperationStatus,
      reservations: { total: interrupt + send, interrupt, send },
      ...ageRange(registryTimes, now),
      file: fileSize(registryPath(options.cwd)),
    },
    results: {
      count: results.length,
      byOutcome,
      byDelivery,
      ...ageRange(resultTimes, now),
      file: fileSize(resultStorePath(options.cwd)),
    },
    runtime: { monitors: boundedCount(options.monitorCount), waiters: boundedCount(options.waiterCount) },
    ...(intercom ? { intercom } : {}),
  };
}

/** Stable compact text rendering for humans; it contains aggregates only. */
export function formatDiagnostics(snapshot: DiagnosticsSnapshot, format: "json" | "text" = "json"): string {
  if (format === "text") {
    const lines = [
      `schemaVersion=${snapshot.schemaVersion}`,
      `registry count=${snapshot.registry.count} active=${snapshot.registry.activeOperations} persistent=${snapshot.registry.byPersistence.persistent} ephemeral=${snapshot.registry.byPersistence.ephemeral}`,
      `registry states=${Object.entries(snapshot.registry.byState).filter(([, count]) => count).map(([state, count]) => `${state}:${count}`).join(",") || "none"}`,
      `registry reservations=${snapshot.registry.reservations.total} interrupt=${snapshot.registry.reservations.interrupt} send=${snapshot.registry.reservations.send}`,
      `results count=${snapshot.results.count} outcomes=${Object.entries(snapshot.results.byOutcome).filter(([, count]) => count).map(([outcome, count]) => `${outcome}:${count}`).join(",") || "none"}`,
      `results delivery=${Object.entries(snapshot.results.byDelivery).filter(([, count]) => count).map(([delivery, count]) => `${delivery}:${count}`).join(",") || "none"}`,
      `runtime monitors=${snapshot.runtime.monitors} waiters=${snapshot.runtime.waiters}`,
      `files registry=${snapshot.registry.file.bytes}B results=${snapshot.results.file.bytes}B`,
    ];
    if (snapshot.intercom) lines.push(`intercom available=${snapshot.intercom.available} count=${snapshot.intercom.count}`);
    return clipUtf8(lines.join("\n"), MAX_DIAGNOSTICS_BYTES, "\n...[diagnostics truncated]");
  }
  const serialized = JSON.stringify(snapshot);
  if (utf8Bytes(serialized) <= MAX_DIAGNOSTICS_BYTES) return serialized;
  // The normal collector is already bounded; retain valid JSON even if a
  // caller supplies a hostile hand-built snapshot to this formatter.
  return JSON.stringify({ schemaVersion: DIAGNOSTICS_SCHEMA_VERSION, truncated: true });
}
