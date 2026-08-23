import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { getMarkdownTheme, SessionManager, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { herdr, resultValue, type HerdrOptions } from "./herdr.js";
import { loadProfile, profileNames } from "./profiles.js";
import { claimOperation, finalizeInterrupt, patchAgent as patchRegistryAgent, readRegistry, releaseInterrupt, releaseSend, removeAgent, reserveInterrupt, reserveSend, updateAgent, updateRegistry, type AgentRegistryExpectation } from "./registry.js";
import { activateOperation, correlatesOperation, createOperation, operationLabel, parseCompletionReport, terminalOperation, type AgentOperation, type CompletionOutcome, type CompletionReport } from "./lifecycle.js";
import { commitResult, findResult, readResults, transitionDelivery, type CompletionResult } from "./result-store.js";
import { atomicWriteFile, ensurePrivateDirectory, readRegularFile, safeUnlinkRegularFile } from "./durable-store.js";
import type { AgentState, ManagedAgent, PeerIdentity } from "./types.js";
import { normalizeLiveState, reconcileAgentState } from "./agent-state.js";
import {
  aggregateResultMessage, batchCompletionMessage, batchSpawnMessage, compactReportDetails, compactResult,
  compactToolDetails, fitNotificationBatchDetails, fitToolDetails, formatCompletionMessage, MAX_MODEL_RESULT_BYTES,
  MAX_RESULT_CONTENT_BYTES, modelVisibleResult, resultFieldPage, resultFieldValue, serializeBoundedJson, textResult,
  type ToolDetails,
} from "./output-projections.js";
import { clipUtf8, compactPeerIdentity, utf8Bytes } from "./output-bounds.js";
import { collectDiagnostics, formatDiagnostics } from "./diagnostics.js";
export { formatCompletionMessage } from "./output-projections.js";

const AgentId = Type.String({ minLength: 1, maxLength: 128, description: "Herdr agent name or pane id" });
const DAY_MS = 86_400_000;
const COMPLETION_LINES = 40;
const MAX_RENDERED_PROMPT_BYTES = 64 * 1024;
const MAX_BATCH_PROMPT_BYTES = 240 * 1024;
// Dynamic parent/deadline/correlation fields are added after pane startup.
// Reserve enough space for them during the preflight that runs before any
// worker process is created.
const PREFLIGHT_PROMPT_OVERHEAD_BYTES = 1024;
const MAX_DIAGNOSTIC_BYTES = 8 * 1024;
const MAX_RESULT_FIELD_BYTES = 8 * 1024;
const MAX_FORK_SERIALIZED_BYTES = 48 * 1024;
const MAX_FORK_ESTIMATED_TOKENS = 12_000;
const FORK_BYTES_PER_TOKEN = 3;
const MAX_REPORT_BYTES = 64 * 1024;
const MAX_REPORT_ITEMS = 32;
const MAX_REPORT_ITEM_CHARS = 512;
const MAX_REPORT_SUMMARY_CHARS = 16_000;
const MAX_INPUT_CHARS = 32_000;
const DEFAULT_BATCH_CONCURRENCY = 4;
const MAX_PEER_GROUP_WORKERS = 32;
const MAX_NOTIFICATION_BATCH_RESULTS = 32;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

function validateContextFiles(files: unknown): string[] {
  if (!Array.isArray(files)) return [];
  return files.map((file, index) => {
    if (typeof file !== "string" || file.length === 0) throw new Error(`contextFiles[${index}] must be a non-empty string`);
    if (CONTROL_CHARACTERS.test(file) || /[\r\n]/u.test(file)) throw new Error(`contextFiles[${index}] must be a single line without control characters`);
    if (utf8Bytes(file) > 512) throw new Error(`contextFiles[${index}] exceeds 512 UTF-8 bytes`);
    // Keep paths data-only in the Markdown list. Quotes/backslashes are not
    // interpreted as syntax here, while controls/newlines are rejected above.
    return file;
  });
}

function assertPromptBudget(prompt: string, workerName: string): number {
  const bytes = utf8Bytes(prompt);
  if (bytes > MAX_RENDERED_PROMPT_BYTES) {
    throw new Error(`Rendered prompt for worker '${workerName}' exceeds ${MAX_RENDERED_PROMPT_BYTES} UTF-8 bytes (${bytes}); shorten task/profile/handoff content`);
  }
  return bytes;
}

/** Keep a pane disappearance recoverable across transient Herdr/list races. */
const STALE_PANE_GRACE_MS = 5_000;
const ORCHESTRATOR_TOOLS = new Set(["herd_spawn", "herd_ask", "herd_wait", "herd_result", "herd_peek", "herd_list", "herd_resume", "herd_interrupt", "herd_close", "herd_manage", "herd_diagnostics"]);
const LAZY_HERD_TOOLS = new Set(["herd_ask", "herd_send", "herd_peek", "herd_list", "herd_resume", "herd_interrupt", "herd_close", "herd_diagnostics"]);
const NotifyPolicy = StringEnum(["always", "if-not-waited", "blockers-only", "never"] as const);

const SpawnSpec = Type.Object({
  task: Type.String({ minLength: 1, maxLength: MAX_INPUT_CHARS }),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  agent: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", description: "Exact project profile name; omit to use Pi defaults (there is no implicit 'default' profile)." })),
  persistent: Type.Optional(Type.Boolean({ description: "Keep the pane/session reusable after settlement; successful turns become idle, while blocked/failed/interrupted turns remain resumable." })),
  separateTab: Type.Optional(Type.Boolean()),
  spaceName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  tabName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: DAY_MS })),
  waitTimeoutMs: Type.Optional(Type.Number({ minimum: 100, maximum: DAY_MS })),
  context: Type.Optional(StringEnum(["fresh", "fork", "handoff"] as const)),
  handoff: Type.Optional(Type.String({ maxLength: 16_000 })),
  contextFiles: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 64 })),
  wait: Type.Optional(Type.Boolean()),
  notify: Type.Optional(NotifyPolicy),
  allowNestedHerd: Type.Optional(Type.Boolean()),
  args: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 32, description: "Additional Pi CLI arguments, e.g. tool restrictions." })),
});

async function listIntercomRoster(cwd: string, timeoutMs: number): Promise<PeerIdentity[]> {
  // Keep the vendored TypeScript module out of the package's narrow NodeNext
  // typecheck graph; Pi/jiti loads it directly at runtime.
  const modulePath = "./intercom/transient.ts";
  const transient = await import(modulePath) as { listTransient(options: { cwd: string; timeoutMs: number }): Promise<PeerIdentity[]> };
  return transient.listTransient({ cwd, timeoutMs });
}

async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;
  const requested = Number.isFinite(limit) ? Math.floor(limit) : 1;
  const concurrency = Math.max(1, Math.min(requested, items.length || 1));
  const workers = Array.from({ length: concurrency }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      try { results[index] = { status: "fulfilled", value: await fn(items[index]!, index) }; }
      catch (reason) { results[index] = { status: "rejected", reason }; }
    }
  });
  await Promise.all(workers);
  return results;
}

/** Timer-backed waits must be cancellable so session shutdown does not retain
 * monitor closures until a stale-pane grace period expires. */
function delayWithAbort(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Operation aborted"));
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("Operation aborted"));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(1, milliseconds));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type HerdrRunner = (args: string[], options?: HerdrOptions) => Promise<unknown>;

export interface HerdmeshOptions {
  /** Herdr command runner; production defaults to the real CLI runner. */
  runner?: HerdrRunner;
  /** Injectable Intercom roster lookup for deterministic readiness tests. */
  listIntercom?: (cwd: string, timeoutMs: number) => Promise<PeerIdentity[]>;
  /** Missing-pane grace; production default is deliberately conservative (5s). */
  stalePaneGraceMs?: number;
}

interface LiveAgent {
  agent?: string;
  name?: string;
  agent_status?: string;
  pane_id?: string;
  tab_id?: string;
  workspace_id?: string;
  state_change_seq?: number;
}

const slug = (value: string, max = 32) =>
  value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max) || "task";

const matchesLive = (entry: LiveAgent, target: string) =>
  entry.name === target || entry.agent === target || entry.pane_id === target;

async function liveAgents(runner: HerdrRunner, signal?: AbortSignal): Promise<LiveAgent[]> {
  const value = resultValue<any>(await runner(["agent", "list"], { signal, timeoutMs: 15_000 }));
  return Array.isArray(value?.agents) ? value.agents : Array.isArray(value) ? value : [];
}

const workerOwnerFile = (cwd: string, paneId: string) => path.join(cwd, ".pi", "runtime", `herdmesh-owner-${paneId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
const operationMarker = (operationId: string) => `[HERDMESH_OPERATION:${operationId}]`;
const correlatedPrompt = (prompt: string, operationId: string) => `${prompt}\n\n${operationMarker(operationId)}`;

async function readAgent(runner: HerdrRunner, target: string, afterText?: string, lines = 20, signal?: AbortSignal): Promise<string> {
  const value = resultValue(await runner([
    "agent", "read", target, "--source", "recent-unwrapped", "--lines", String(Math.min(100, Math.max(1, lines))),
  ], { signal, timeoutMs: 15_000 }));
  let raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (afterText) {
    const marker = raw.lastIndexOf(afterText);
    if (marker >= 0) raw = raw.slice(marker + afterText.length);
  }
  const outputLines = raw.split("\n");
  const border = outputLines.findIndex((line) => /^─{20,}$/u.test(line.trim()));
  const report = (border >= 0 ? outputLines.slice(0, border) : outputLines).slice(-Math.min(100, Math.max(1, lines))).join("\n").trim();
  return report;
}

async function closeChild(runner: HerdrRunner, name: string, paneId: string): Promise<void> {
  try {
    await runner(["agent", "prompt", name, "/exit"], { timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 750));
  } catch {
    try { await runner(["agent", "send-keys", name, "ctrl+c"], { timeoutMs: 5_000 }); } catch { /* already gone */ }
  }
  try { await runner(["pane", "close", paneId], { timeoutMs: 10_000 }); } catch { /* already closed */ }
}

function renderCall(action: string, target: string | undefined, theme: Theme, meta?: string): Text {
  let output = theme.fg("toolTitle", theme.bold("herd")) + theme.fg("dim", " › ") + theme.fg("muted", action);
  if (target) output += ` ${theme.fg("accent", target)}`;
  if (meta) output += `\n${theme.fg("dim", `  ${meta}`)}`;
  return new Text(output, 0, 0);
}

function stateMark(state: AgentState, theme: Theme): string {
  switch (state) {
    case "done": return theme.fg("success", "✓");
    case "idle": return theme.fg("success", "○");
    case "working": return theme.fg("warning", "◆");
    case "starting": return theme.fg("warning", "◌");
    case "blocked": return theme.fg("warning", "!");
    case "closing": return theme.fg("muted", "◇");
    case "failed": return theme.fg("error", "×");
    case "interrupted": return theme.fg("warning", "Ⅱ");
    default: return theme.fg("dim", "?");
  }
}

function elapsedSince(value: string | undefined): string {
  if (!value) return "--:--";
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function renderResult(result: any, options: { expanded: boolean; isPartial?: boolean }, theme: Theme): Text | Container {
  const details = result.details as ToolDetails | undefined;
  if (options.isPartial) {
    const raw = String(result.content?.[0]?.text ?? "Working").replace(/…/g, "");
    return new Text(`${theme.fg("warning", "◌")} ${theme.fg("muted", raw)}`, 0, 0);
  }
  if (details?.agents) {
    const profiles = details.profiles ?? [];
    if (details.agents.length === 0) {
      const suffix = profiles.length > 0 && options.expanded ? `\n${theme.fg("dim", `profiles  ${profiles.join(" · ")}`)}` : "";
      return new Text(`${theme.fg("dim", "○")} ${theme.fg("muted", "No managed agents")}${suffix}`, 0, 0);
    }
    let output = theme.fg("muted", `${details.agents.length} managed agent${details.agents.length === 1 ? "" : "s"}`);
    for (const agent of details.agents) {
      const mode = agent.persistent ? "persistent" : "ephemeral";
      const line = `${stateMark(agent.state, theme)} ${theme.fg("accent", agent.name)} ${theme.fg("muted", agent.state)} ${theme.fg("dim", `· ${mode} · ${elapsedSince(agent.activeOperation?.startedAt ?? agent.createdAt)}`)}`;
      output += `\n${theme.fg("dim", "┌─")} ${line}\n${theme.fg("dim", "└─")} ${theme.fg("dim", options.expanded ? `${agent.role} · ${agent.paneId}${agent.task ? ` · ${agent.task.slice(0, 80)}` : ""}` : "working timer / context available in expanded view")}`;
    }
    if (options.expanded && profiles.length > 0) output += `\n${theme.fg("dim", `profiles  ${profiles.join(" · ")}`)}`;
    return new Text(output, 0, 0);
  }
  const agent = details?.agent;
  const state = agent?.state ?? (details?.action === "close" ? "done" : "idle");
  const label = agent?.name ?? details?.action ?? "done";
  let output = `${stateMark(state, theme)} ${theme.fg("accent", label)}`;
  if (agent) output += ` ${theme.fg("muted", agent.state)} ${theme.fg("dim", `· ${agent.persistent ? "persistent" : "ephemeral"}`)}`;
  const operation = details?.operation ?? agent?.activeOperation;
  if (operation) output += ` ${theme.fg("dim", `· ${operationLabel(operation)}`)}`;
  if (details?.message) {
    const message = details.message.length > 160 ? `${details.message.slice(0, 157)}...` : details.message;
    output += `\n${theme.fg("dim", `  ${message}`)}`;
  }
  if (!options.expanded || !details?.report) return new Text(output, 0, 0);
  const container = new Container();
  container.addChild(new Text(output, 0, 0));
  container.addChild(new Markdown(details.report.raw, 0, 0, getMarkdownTheme()));
  return container;
}

export function createHerdmeshExtension(
  optionsOrRunner: HerdmeshOptions | HerdrRunner = {},
): (pi: ExtensionAPI) => void {
  const options = typeof optionsOrRunner === "function" ? {} : optionsOrRunner;
  const runner: HerdrRunner = typeof optionsOrRunner === "function" ? optionsOrRunner : options.runner ?? herdr;
  const listRoster = options.listIntercom ?? listIntercomRoster;
  const stalePaneGraceMs = options.stalePaneGraceMs ?? STALE_PANE_GRACE_MS;
  return (pi: ExtensionAPI): void => {
  const monitors = new Map<string, AbortController>();
  const pendingMonitorRestarts = new Map<string, Set<ReturnType<typeof setTimeout>>>();
  const waiters = new Map<string, number>();
  const reservedNames = new Set<string>();
  const missingPanes = new Map<string, { operationId?: string; since: number }>();
  let runtimeActive = false;
  let parentBusy = false;
  // SessionManager mutates its current session while extracting a branch.
  // Serialize the complete snapshot/fork/restore transaction so concurrent
  // batch workers cannot fork one another's temporary branch.
  let forkQueue: Promise<void> = Promise.resolve();
  const withForkMutex = async <T>(fn: () => Promise<T>): Promise<T> => {
    const previous = forkQueue;
    let release!: () => void;
    forkQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await fn(); } finally { release(); }
  };

  const ownerCwd = (agent: Pick<ManagedAgent, "cwd" | "registryCwd">): string => agent.registryCwd ?? agent.cwd;

  const patchAgent = (cwd: string, id: string, patch: Partial<ManagedAgent>, expected: AgentRegistryExpectation = {}): ManagedAgent | undefined =>
    patchRegistryAgent(cwd, id, expected, patch);

  const cleanupEphemeral = async (agent: ManagedAgent) => {
    if (agent.persistent) return;
    const operationId = agent.activeOperation?.operationId;
    const reservation = operationId ?? `cleanup:${randomUUID()}`;
    // Reserve cleanup before any awaited pane operation. Terminal ephemeral
    // rows are otherwise still eligible for send/resume and a stale cleanup
    // could close/remove a replacement generation.
    const expected: AgentRegistryExpectation = {
      operationId: operationId ?? null,
      operationStatus: operationId ? (agent.activeOperation?.status ?? null) : null,
      interruptReservation: null,
      sendReservation: null,
      name: agent.name,
      paneId: agent.paneId,
    };
    const owned = updateAgent(ownerCwd(agent), agent.id, expected, (entry) => ({ ...entry, interruptReservation: reservation }));
    if (!owned) return;
    await closeChild(runner, owned.name, owned.paneId);
    if (owned.sessionFile) { try { fs.unlinkSync(owned.sessionFile); } catch { /* already removed */ } }
    if (owned.ownerFile) safeUnlinkRegularFile(owned.ownerFile);
    removeAgent(ownerCwd(owned), owned.id, {
      operationId: operationId ?? null,
      interruptReservation: reservation,
      sendReservation: null,
      name: owned.name,
      paneId: owned.paneId,
    });
  };

  /** Retry an absent pane before declaring an operation lost. */
  const findLiveAgentWithGrace = async (item: ManagedAgent, signal?: AbortSignal): Promise<LiveAgent | undefined> => {
    // Start the recovery window after the first liveAgents result, so a slow
    // listing cannot consume the grace period before it has been observed.
    const initialLive = await liveAgents(runner, signal);
    const deadline = Date.now() + stalePaneGraceMs;
    const initialMatch = initialLive.find((entry) => matchesLive(entry, item.name) || entry.pane_id === item.paneId);
    if (initialMatch) return initialMatch;
    while (true) {
      if (signal?.aborted) return undefined;
      const live = (await liveAgents(runner, signal)).find((entry) => matchesLive(entry, item.name) || entry.pane_id === item.paneId);
      if (live) return live;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return undefined;
      await delayWithAbort(Math.min(100, remaining), signal);
    }
  };

  const operationMatches = (current: ManagedAgent | undefined, operation?: AgentOperation): boolean =>
    correlatesOperation(current?.id, current?.state, current?.activeOperation?.operationId, operation?.operationId);

  /** Build a lock-held CAS condition for a monitor's observed generation. */
  const generationExpectation = (agent: Pick<ManagedAgent, "activeOperation" | "name" | "paneId">, status?: AgentOperation["status"]): AgentRegistryExpectation => ({
    operationId: agent.activeOperation?.operationId ?? null,
    ...(status === undefined ? {} : { operationStatus: status }),
    interruptReservation: null,
    sendReservation: null,
    name: agent.name,
    paneId: agent.paneId,
  });

  const compactOperationDetails = (operation: AgentOperation | undefined): AgentOperation | undefined => operation
    ? { ...operation, prompt: operation.prompt.slice(0, 160), task: undefined }
    : undefined;

  const notificationAgent = (agent: ManagedAgent): ManagedAgent => ({
    id: agent.id, name: agent.name, role: agent.role, paneId: agent.paneId, tabId: agent.tabId,
    workspaceId: agent.workspaceId, parentPaneId: agent.parentPaneId, parentAgent: agent.parentAgent,
    cwd: agent.cwd, registryCwd: agent.registryCwd, task: agent.task === undefined ? undefined : clipUtf8(agent.task, 256, "…"), state: agent.state, persistent: agent.persistent,
    peerGroup: agent.peerGroup, peerRoster: agent.peerRoster?.slice(0, MAX_PEER_GROUP_WORKERS).map((peer) => compactPeerIdentity(peer as unknown as Record<string, unknown>) as PeerIdentity),
    createdAt: agent.createdAt, updatedAt: agent.updatedAt, completedAt: agent.completedAt,
    activeOperation: compactOperationDetails(agent.activeOperation), notify: agent.notify,
  });

  const notifyParent = (type: CompletionOutcome, agent: ManagedAgent, report: CompletionReport): boolean => {
    if (!runtimeActive) return false;
    const operation = agent.activeOperation;
    const current = readRegistry(ownerCwd(agent)).find((entry) => entry.id === agent.id);
    if (!operationMatches(current, operation)) return false;
    const content = formatCompletionMessage(agent.name, type, operation, report);
    try {
      const details = fitToolDetails(content, {
        action: "notification",
        agent: notificationAgent(agent),
        operation: compactOperationDetails(operation),
        report: compactReportDetails(report),
      });
      pi.sendMessage({ customType: type === "completed" ? "herdmesh_complete" : `herdmesh_${type}`, content, display: true, details }, { deliverAs: "followUp", triggerTurn: true });
      return true;
    } catch { return false; }
  };

  const notifyStored = (cwd: string, result: CompletionResult): boolean => {
    if (!runtimeActive) return false;
    const agent = { id: result.agentId, name: result.agentName, role: result.agentName, paneId: result.paneId, cwd, parentPaneId: result.parentPaneId, parentAgent: result.parentAgent, persistent: result.persistent === true, state: result.outcome === "completed" ? "done" as const : result.outcome, createdAt: result.completedAt, activeOperation: result.operation };
    const content = formatCompletionMessage(result.agentName, result.outcome, result.operation, result.report);
    if (!transitionDelivery(cwd, result.operationId, "pending", "notified")) return false;
    try {
      const details = fitToolDetails(content, {
        action: "notification",
        agent: notificationAgent(agent),
        operation: compactOperationDetails(result.operation),
        report: compactReportDetails(result.report),
      });
      pi.sendMessage({ customType: result.outcome === "completed" ? "herdmesh_complete" : `herdmesh_${result.outcome}`, content, display: true, details }, { deliverAs: "followUp", triggerTurn: true });
      return true;
    } catch {
      transitionDelivery(cwd, result.operationId, "notified", "pending");
      return false;
    }
  };

  const notifyStoredBatch = (cwd: string, results: CompletionResult[]): boolean => {
    if (!runtimeActive || results.length === 0) return false;
    if (results.length === 1) return notifyStored(cwd, results[0]!);

    let notified = false;
    for (let start = 0; start < results.length; start += MAX_NOTIFICATION_BATCH_RESULTS) {
      const claimed = results
        .slice(start, start + MAX_NOTIFICATION_BATCH_RESULTS)
        .filter((result) => transitionDelivery(cwd, result.operationId, "pending", "notified"));
      if (!claimed.length) continue;
      const content = batchCompletionMessage(claimed);
      const details = fitNotificationBatchDetails(content, claimed);
      try {
        pi.sendMessage({
          customType: "herdmesh_batch",
          content,
          display: true,
          details,
        }, { deliverAs: "followUp", triggerTurn: true });
        notified = true;
      } catch {
        for (const result of claimed) transitionDelivery(cwd, result.operationId, "notified", "pending");
        return notified;
      }
    }
    return notified;
  };

  const flushPendingNotifications = (cwd: string): boolean => {
    if (parentBusy || !runtimeActive) return false;
    const currentPane = process.env.HERDR_PANE_ID;
    const pending = readResults(cwd).filter((result) => result.delivery === "pending" && result.parentPaneId === currentPane);
    return notifyStoredBatch(cwd, pending);
  };

  // Successful completions that arrive while the parent is running remain
  // persisted as pending and are flushed once, as one batch, at agent_settled.
  const commitTerminal = (agent: ManagedAgent, outcome: CompletionOutcome, report: CompletionReport): CompletionResult | undefined => {
    const operation = agent.activeOperation;
    if (!operation || operation.status === "active") return undefined;
    const hasWaiter = [operation.operationId, agent.id, agent.name, agent.paneId].some((key) => waiters.has(key));
    const policy = agent.notify ?? "blockers-only";
    const shouldNotify = policy === "always"
      || (policy === "if-not-waited" && !hasWaiter)
      || (policy === "blockers-only" && outcome !== "completed");
    const cwd = ownerCwd(agent);
    const result = commitResult(cwd, { operationId: operation.operationId, agentId: agent.id, agentName: agent.name, paneId: agent.paneId, operation, outcome, report, parentPaneId: agent.parentPaneId, parentAgent: agent.parentAgent, persistent: agent.persistent, delivery: shouldNotify ? "pending" : "wait-suppressed" });
    if (!shouldNotify) return result;
    if (outcome === "completed" && parentBusy) return result;
    if (transitionDelivery(cwd, operation.operationId, "pending", "notified") && !notifyParent(outcome, agent, report)) {
      transitionDelivery(cwd, operation.operationId, "notified", "pending");
    }
    return result;
  };

  const settle = async (item: ManagedAgent, controller: AbortController, reportMarker = item.task ?? item.activeOperation?.prompt) => {
    const active = () => runtimeActive && !controller.signal.aborted;
    if (!active()) return;
    let current = readRegistry(ownerCwd(item)).find((entry) => entry.id === item.id);
    if (!operationMatches(current, item.activeOperation)) return;
    if (item.activeOperation?.deadlineAt && Date.parse(item.activeOperation.deadlineAt) <= Date.now()) {
      const report = parseCompletionReport("Worker operation timeout", { outcome: "failed" });
      const failed = patchAgent(ownerCwd(item), item.id, { state: "failed", lastError: "timeout", activeOperation: terminalOperation(item.activeOperation, "failed"), completionReport: report }, generationExpectation(item, "active"));
      if (failed) { commitTerminal(failed, "failed", report); await cleanupEphemeral(failed); }
      return;
    }
    if (current?.activeOperation?.status && current.activeOperation.status !== "active") return;
    let state: AgentState = "idle";
    try {
      if (!active()) return;
      const live = await findLiveAgentWithGrace(item, controller.signal);
      if (!active()) return;
      if (!live) throw new Error("Worker disappeared before reaching a settled state");
      state = reconcileAgentState(item, live.agent_status);
    } catch {
      // A pane can briefly disappear while Herdr is recreating/listing it.
      // The bounded grace above is deliberately recovery-safe; after it the
      // monitor's failure path persists a terminal result.
      state = "unknown";
    }
    if (state === "working" || state === "starting") {
      const remaining = item.activeOperation?.deadlineAt ? Math.max(1_000, Date.parse(item.activeOperation.deadlineAt) - Date.now()) : DAY_MS;
      if (!active()) return;
      await runner(["agent", "wait", item.name, "--until", "idle", "--until", "done", "--until", "blocked", "--timeout", String(remaining)], { signal: controller.signal, timeoutMs: remaining + 5_000 });
      if (!active()) return;
      const list = await liveAgents(runner, controller.signal);
      if (!active()) return;
      state = reconcileAgentState(item, list.find((entry) => matchesLive(entry, item.name) || entry.pane_id === item.paneId)?.agent_status);
    }
    // Re-check after blocking Herdr calls: a completion arriving after the
    // deadline must be classified as a timeout, never as completed.
    if (item.activeOperation?.deadlineAt && Date.parse(item.activeOperation.deadlineAt) <= Date.now()) {
      const report = parseCompletionReport("Worker operation timeout", { outcome: "failed" });
      const failed = patchAgent(ownerCwd(item), item.id, { state: "failed", lastError: "timeout", activeOperation: terminalOperation(item.activeOperation, "failed"), completionReport: report }, generationExpectation(item, "active"));
      if (failed) { commitTerminal(failed, "failed", report); await cleanupEphemeral(failed); }
      return;
    }
    if (!active()) return;
    let raw = await readAgent(runner, item.name, reportMarker, COMPLETION_LINES, controller.signal).catch(() => "");
    if (!active()) return;
    // A worker may reach a settled state before the deadline while collecting
    // its report crosses it. The deadline wins over a late completion.
    if (item.activeOperation?.deadlineAt && Date.parse(item.activeOperation.deadlineAt) <= Date.now()) {
      const report = parseCompletionReport("Worker operation timeout", { outcome: "failed" });
      const failed = patchAgent(ownerCwd(item), item.id, { state: "failed", lastError: "timeout", activeOperation: terminalOperation(item.activeOperation, "failed"), completionReport: report }, generationExpectation(item, "active"));
      if (failed) { commitTerminal(failed, "failed", report); await cleanupEphemeral(failed); }
      return;
    }
    // Terminal state remains authoritative for unstructured prose. A report
    // submitted through herd_report is explicitly structured and may declare
    // blocked/failed/interrupted even though Pi itself settles to idle.
    const observedOutcome: CompletionOutcome | undefined = state === "blocked"
      ? "blocked"
      : state === "idle" || state === "done" ? "completed" : undefined;
    if (!observedOutcome) throw new Error("Worker disappeared before reaching a settled state");
    // Herdr may expose idle at the boundary of a terminating tool call a few
    // milliseconds before the registry write becomes visible. Give the
    // structured channel a short bounded grace window before falling back.
    for (let attempt = 0; attempt < 5; attempt++) {
      current = readRegistry(ownerCwd(item)).find((entry) => entry.id === item.id);
      if (current?.submittedReport?.operationId === item.activeOperation?.operationId) break;
      await delayWithAbort(25, controller.signal);
      if (!active()) return;
    }
    const submittedEnvelope = current?.submittedReport;
    const submitted = submittedEnvelope && submittedEnvelope.operationId === item.activeOperation?.operationId
      ? submittedEnvelope.report
      : undefined;
    if (!submitted && !raw.trim()) {
      if (!active()) return;
      raw = await readAgent(runner, item.name, reportMarker, COMPLETION_LINES, controller.signal).catch(() => "");
      if (!active()) return;
    }
    const outcome = submitted?.outcome ?? observedOutcome;
    const report = { ...(submitted ?? parseCompletionReport(raw, { outcome })), outcome };
    if (!operationMatches(current, item.activeOperation) || (current?.activeOperation && current.activeOperation.status !== "active")) return;
    const operation = item.activeOperation ? terminalOperation(item.activeOperation, outcome) : undefined;
    if (outcome === "blocked") {
      const blocked = patchAgent(ownerCwd(item), item.id, { state: "blocked", activeOperation: operation, completionReport: report }, generationExpectation(item, "active"));
      if (blocked) commitTerminal(blocked, "blocked", report);
      return;
    }
    const terminal = outcome === "completed" ? (item.persistent ? "idle" : "done") : outcome;
    const done = patchAgent(ownerCwd(item), item.id, { state: terminal, activeOperation: operation, completionReport: report, completedAt: new Date().toISOString() }, generationExpectation(item, "active"));
    if (!done) return;
    commitTerminal(done, outcome, report);
    if (!done.persistent && !controller.signal.aborted) await cleanupEphemeral(done);
  };

  const cancelPendingMonitorRestarts = (agentId?: string): void => {
    const groups = agentId === undefined
      ? [...pendingMonitorRestarts.values()]
      : [pendingMonitorRestarts.get(agentId)].filter((group): group is Set<ReturnType<typeof setTimeout>> => group !== undefined);
    for (const group of groups) {
      for (const timer of group) clearTimeout(timer);
      group.clear();
    }
    if (agentId === undefined) pendingMonitorRestarts.clear();
    else pendingMonitorRestarts.delete(agentId);
  };

  const monitorExisting = (item: ManagedAgent) => {
    if (!runtimeActive) return;
    // A restart timer is superseded once a new monitor wins this generation.
    cancelPendingMonitorRestarts(item.id);
    // An active generation remains monitorable even if its live pane has
    // already reached idle. This is possible when a steering reservation
    // prevented the previous monitor from winning its terminal CAS.
    if (monitors.has(item.id) || (["idle", "done", "failed", "interrupted", "closing"].includes(item.state) && item.activeOperation?.status !== "active")) return;
    const controller = new AbortController();
    monitors.set(item.id, controller);
    void settle(item, controller).catch(async (error) => {
      if (controller.signal.aborted) return;
      const timedOut = !!item.activeOperation?.deadlineAt && Date.parse(item.activeOperation.deadlineAt) <= Date.now();
      const report = parseCompletionReport(timedOut ? "Worker operation timeout" : (error instanceof Error ? error.message : String(error)), { outcome: "failed" });
      const current = readRegistry(ownerCwd(item)).find((entry) => entry.id === item.id);
      if (!operationMatches(current, item.activeOperation)) return;
      const failed = patchAgent(ownerCwd(item), item.id, { state: "failed", lastError: report.raw, activeOperation: item.activeOperation ? terminalOperation(item.activeOperation, "failed") : undefined, completionReport: report }, generationExpectation(item, "active"));
      if (failed) { commitTerminal(failed, "failed", report); await cleanupEphemeral(failed); }
    }).finally(() => {
      if (monitors.get(item.id) === controller) monitors.delete(item.id);
    });
  };

  // A steering prompt does not own a new operation, but its reservation can
  // briefly block the monitor that owns the existing generation. Restart that
  // monitor only after releasing the reservation and after the old monitor's
  // finally has run, otherwise it could delete the newly installed monitor.
  const restartReleasedSendMonitor = (released: ManagedAgent): void => {
    if (!runtimeActive) return;
    monitors.get(released.id)?.abort();
    cancelPendingMonitorRestarts(released.id);
    const operationId = released.activeOperation?.operationId;
    if (!operationId) return;
    let timer!: ReturnType<typeof setTimeout>;
    const timers = pendingMonitorRestarts.get(released.id) ?? new Set<ReturnType<typeof setTimeout>>();
    pendingMonitorRestarts.set(released.id, timers);
    timer = setTimeout(() => {
      timers.delete(timer);
      if (timers.size === 0) pendingMonitorRestarts.delete(released.id);
      if (!runtimeActive) return;
      const current = readRegistry(ownerCwd(released)).find((entry) => entry.id === released.id);
      if (!runtimeActive) return;
      if (!current || current.id !== released.id || current.name !== released.name || current.paneId !== released.paneId
        || current.activeOperation?.operationId !== operationId
        || current.activeOperation?.status !== "active" || current.sendReservation) return;
      monitorExisting(current);
    }, 0);
    // A pending restart must never keep the host event loop alive.
    (timer as unknown as { unref?: () => void }).unref?.();
    timers.add(timer);
  };

  const supervisePrompt = (item: ManagedAgent, prompt: string, reportMarker = prompt) => {
    // A replacement operation supersedes any deferred restart for this row.
    cancelPendingMonitorRestarts(item.id);
    const previous = monitors.get(item.id);
    previous?.abort();
    const controller = new AbortController();
    monitors.set(item.id, controller);
    void (async () => {
      try {
        if (!patchAgent(ownerCwd(item), item.id, { state: "working", lastError: undefined }, generationExpectation(item, "active"))) return;
        const remaining = item.activeOperation?.deadlineAt ? Math.max(1_000, Date.parse(item.activeOperation.deadlineAt) - Date.now()) : DAY_MS;
        await runner([
          "agent", "prompt", item.name, prompt, "--wait", "--until", "idle", "--until", "done", "--until", "blocked", "--timeout", String(remaining),
        ], { signal: controller.signal, timeoutMs: remaining + 5_000 });
        await settle(item, controller, reportMarker);
      } catch (error) {
        if (controller.signal.aborted) return;
        const timedOut = !!item.activeOperation?.deadlineAt && Date.parse(item.activeOperation.deadlineAt) <= Date.now();
        const report = parseCompletionReport(timedOut ? "Worker operation timeout" : (error instanceof Error ? error.message : String(error)), { outcome: "failed" });
        const current = readRegistry(ownerCwd(item)).find((entry) => entry.id === item.id);
        if (!operationMatches(current, item.activeOperation)) return;
        const failed = patchAgent(ownerCwd(item), item.id, { state: "failed", lastError: report.raw, activeOperation: item.activeOperation ? terminalOperation(item.activeOperation, "failed") : undefined, completionReport: report }, generationExpectation(item, "active"));
        if (failed) { commitTerminal(failed, "failed", report); await cleanupEphemeral(failed); }
      } finally {
        if (monitors.get(item.id) === controller) monitors.delete(item.id);
      }
    })();
  };

  pi.on("session_start", async (_event, ctx) => {
    runtimeActive = true;
    parentBusy = typeof (ctx as any).isIdle === "function" ? !(ctx as any).isIdle() : false;
    const currentPane = process.env.HERDR_PANE_ID;
    let self = currentPane ? readRegistry(ctx.cwd).find((entry) => entry.paneId === currentPane) : undefined;
    if (currentPane && !self) {
      try {
        const pointer = JSON.parse(readRegularFile(workerOwnerFile(ctx.cwd, currentPane))) as { registryCwd?: unknown; managedWorker?: unknown; allowNestedHerd?: unknown };
        if (typeof pointer.registryCwd === "string") self = readRegistry(pointer.registryCwd).find((entry) => entry.paneId === currentPane);
        // The pointer is written before Pi starts, while the full registry item
        // is committed immediately after readiness. This closes the startup
        // race where session_start could otherwise classify a worker as parent.
        if (!self && pointer.managedWorker === true) self = { allowNestedHerd: pointer.allowNestedHerd === true } as ManagedAgent;
      } catch { /* ordinary parent sessions have no owner pointer */ }
    }
    if (typeof (pi as any).getActiveTools === "function" && typeof (pi as any).setActiveTools === "function") {
      const active = (pi as any).getActiveTools() as string[];
      if (self && !self.allowNestedHerd) {
        (pi as any).setActiveTools(active.filter((name) => !ORCHESTRATOR_TOOLS.has(name)));
      } else if (!self) {
        // Keep the common orchestration path small. herd_manage activates
        // diagnostics and lifecycle controls additively on demand.
        (pi as any).setActiveTools(active.filter((name) => !LAZY_HERD_TOOLS.has(name) && name !== "herd_report"));
      }
    }
    if (currentPane) flushPendingNotifications(ctx.cwd);
    // Every worker loads project extensions too. Only the Pi process that owns
    // an agent may recover its monitor, otherwise children race the parent to
    // report and close the same pane. Legacy active entries receive a persisted
    // synthetic operation before monitoring so recovery is generation-safe.
    for (const item of readRegistry(ctx.cwd)) {
      if (!item.parentPaneId || item.parentPaneId !== currentPane) continue;
      let recovered = item;
      if (!item.activeOperation && ["starting", "working", "blocked", "unknown"].includes(item.state)) {
        const operation = createOperation("spawn", item.task ?? `Recovered ${item.name}`, item.updatedAt ?? item.createdAt);
        const recoveredEntry = updateAgent(ctx.cwd, item.id, {
          operationId: null,
          state: ["starting", "working", "blocked", "unknown"],
          name: item.name,
          paneId: item.paneId,
        }, (entry) => ({ ...entry, activeOperation: operation }));
        recovered = recoveredEntry ?? item;
      }
      monitorExisting(recovered);
    }
  });

  pi.on("agent_start", () => { parentBusy = true; });
  pi.on("agent_settled", async (_event, ctx) => {
    parentBusy = false;
    flushPendingNotifications(ctx.cwd);
  });

  pi.on("session_shutdown", async () => {
    runtimeActive = false;
    parentBusy = false;
    cancelPendingMonitorRestarts();
    for (const controller of monitors.values()) controller.abort();
    monitors.clear();
  });

  const lifecycleMessage = (kind: CompletionOutcome) => (message: any, options: any, theme: Theme) => {
    const details = message.details as { agent?: ManagedAgent; operation?: AgentOperation; report?: CompletionReport } | undefined;
    const agent = details?.agent;
    const operation = details?.operation ?? agent?.activeOperation;
    const state: AgentState = kind === "completed" ? "done" : kind;
    const container = new Container();
    let header = `${stateMark(state, theme)} ${theme.fg("toolTitle", theme.bold("herd"))}${theme.fg("dim", " › ")}${theme.fg("accent", agent?.name ?? "worker")} ${theme.fg("muted", kind)}`;
    if (operation) header += ` ${theme.fg("dim", `· ${operationLabel(operation)}`)}`;
    if (agent) header += ` ${theme.fg("dim", `· ${agent.persistent ? "persistent" : "ephemeral"}`)}`;
    container.addChild(new Text(header, options.outputPad, 0));
    if (options.expanded && details?.report) container.addChild(new Markdown(details.report.raw, options.outputPad, 0, getMarkdownTheme()));
    if (kind === "failed" && agent?.lastError) container.addChild(new Text(theme.fg("error", agent.lastError), options.outputPad, 0));
    return container;
  };
  pi.registerMessageRenderer("herdmesh_complete", lifecycleMessage("completed"));
  pi.registerMessageRenderer("herdmesh_completed", lifecycleMessage("completed"));
  pi.registerMessageRenderer("herdmesh_blocked", lifecycleMessage("blocked"));
  pi.registerMessageRenderer("herdmesh_failed", lifecycleMessage("failed"));
  pi.registerMessageRenderer("herdmesh_interrupted", lifecycleMessage("interrupted"));
  pi.registerMessageRenderer("herdmesh_batch", (message: any, options: any, theme: Theme) => {
    const results = (message.details?.results ?? []) as Array<{ agentName: string; outcome: CompletionOutcome }>;
    const summary = results.map((result) => `${stateMark(result.outcome === "completed" ? "done" : result.outcome, theme)} ${theme.fg("accent", result.agentName)} ${theme.fg("muted", result.outcome)}`).join("\n");
    return new Text(summary || message.content, options.outputPad, 0);
  });

  const waitForMany = async (keys: string[], timeoutMs: number | undefined, signal: AbortSignal | undefined, ctx: any, onUpdate?: (value: any) => void, alreadyClaimed = false, perKeyDeadlines?: Map<string, number>): Promise<CompletionResult[]> => {
    // Resolve names/panes/agent IDs to their current operation generation
    // before de-duplicating. De-duplicating raw keys alone lets an operationId
    // plus its target name count as two completed results.
    const canonical = (key: string): string => {
      const managed = readRegistry(ctx.cwd).find((entry) => entry.name === key || entry.paneId === key || entry.id === key || entry.activeOperation?.operationId === key);
      if (managed?.activeOperation?.operationId) return managed.activeOperation.operationId;
      return findResult(ctx.cwd, key)?.operationId ?? key;
    };
    const unique = [...new Set(keys.filter(Boolean).map(canonical))];
    if (!unique.length) throw new Error("At least one operationId or target is required");
    if (!alreadyClaimed) unique.forEach((key) => waiters.set(key, (waiters.get(key) ?? 0) + 1));
    const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;
    let lastProgress = -1;
    let lastUpdateAt = 0;
    try {
      while (true) {
        if (signal?.aborted) throw new Error("Wait aborted");
        const byKey = new Map(unique.map((key) => [key, findResult(ctx.cwd, key)]));
        // A target can still resolve to the same durable row after a reload;
        // retain stable operation order while guaranteeing one result per ID.
        const results = [...new Map([...byKey.values()].filter(Boolean).map((result) => [result!.operationId, result!])).values()] as CompletionResult[];
        if (results.length !== lastProgress || Date.now() - lastUpdateAt >= 2_000) {
          onUpdate?.(textResult(`Waiting: ${results.length}/${unique.length} agents complete`, { action: "wait", message: `${results.length}/${unique.length} complete` }));
          lastProgress = results.length;
          lastUpdateAt = Date.now();
        }
        if (results.length === unique.length) {
          for (const result of results) transitionDelivery(ctx.cwd, result.operationId, "pending", "wait-suppressed");
          return results;
        }
        const now = Date.now();
        const expiredKey = unique.find((key) => !byKey.get(key) && (perKeyDeadlines?.get(key) ?? Number.POSITIVE_INFINITY) <= now);
        if (expiredKey) throw new Error(`Wait timed out for operation ${expiredKey}`);
        if (now >= deadline) throw new Error(`Wait timed out (${unique.length} operations)`);
        const nextKeyDeadline = Math.min(...unique.filter((key) => !byKey.get(key)).map((key) => perKeyDeadlines?.get(key) ?? Number.POSITIVE_INFINITY));
        const wakeAt = Math.min(deadline, nextKeyDeadline, now + 250);
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); reject(new Error("Wait aborted")); };
          const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, Math.max(1, wakeAt - now));
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
    } finally {
      if (!alreadyClaimed) unique.forEach((key) => { const count = (waiters.get(key) ?? 1) - 1; if (count > 0) waiters.set(key, count); else waiters.delete(key); });
    }
  };

  pi.registerTool({
    name: "herd_manage", label: "Load Herdmesh controls", description: "Activate optional Herdmesh tools.",
    parameters: Type.Object({ tools: Type.Optional(Type.Array(StringEnum([...LAZY_HERD_TOOLS] as [string, ...string[]]), { minItems: 1, maxItems: 8 })) }),
    async execute(_id, params) {
      const requested = params.tools ?? [...LAZY_HERD_TOOLS];
      const active = typeof (pi as any).getActiveTools === "function" ? (pi as any).getActiveTools() as string[] : [];
      if (typeof (pi as any).setActiveTools === "function") (pi as any).setActiveTools([...new Set([...active, ...requested])]);
      return textResult(`Activated Herdmesh tools: ${requested.join(", ")}`, { action: "manage" });
    },
    renderCall(_args, theme) { return renderCall("manage", undefined, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_diagnostics", label: "Herdmesh diagnostics", description: "Bounded aggregate health snapshot.",
    parameters: Type.Object({ format: Type.Optional(StringEnum(["json", "text"] as const)) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      let intercom: { available: boolean; statuses: string[] } | undefined;
      try {
        const peers = await listRoster(ctx.cwd, 2_000);
        intercom = { available: true, statuses: peers.map((peer) => peer.status).filter((status): status is string => typeof status === "string") };
      } catch {
        // Intercom is optional. Do not expose connection/configuration errors,
        // which may contain local paths or environment-derived details.
        intercom = { available: false, statuses: [] };
      }
      const snapshot = collectDiagnostics({
        cwd: ctx.cwd,
        monitorCount: monitors.size,
        waiterCount: waiters.size,
        intercom,
      });
      return textResult(formatDiagnostics(snapshot, params.format ?? "json"), { action: "diagnostics" });
    },
    renderCall(_args, theme) { return renderCall("diagnostics", undefined, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_report", label: "Submit structured worker report", description: "Submit the current managed worker operation's structured terminal report. Available to workers; terminal scraping is only a fallback.",
    parameters: Type.Object({
      outcome: StringEnum(["completed", "blocked", "failed", "interrupted"] as const),
      files: Type.Optional(Type.Array(Type.String({ maxLength: MAX_REPORT_ITEM_CHARS }), { maxItems: MAX_REPORT_ITEMS })),
      checks: Type.Optional(Type.Array(Type.String({ maxLength: MAX_REPORT_ITEM_CHARS }), { maxItems: MAX_REPORT_ITEMS })),
      risks: Type.Optional(Type.Array(Type.String({ maxLength: MAX_REPORT_ITEM_CHARS }), { maxItems: MAX_REPORT_ITEMS })),
      summary: Type.Optional(Type.String({ maxLength: MAX_REPORT_SUMMARY_CHARS })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const paneId = process.env.HERDR_PANE_ID;
      if (!paneId) throw new Error("herd_report is only available inside a Herdr-managed worker pane");
      let cursor = path.resolve(ctx.cwd);
      let owner: string | undefined;
      let agent: ManagedAgent | undefined;
      try {
        const pointer = JSON.parse(readRegularFile(workerOwnerFile(ctx.cwd, paneId))) as { registryCwd?: unknown };
        if (typeof pointer.registryCwd === "string") {
          const found = readRegistry(pointer.registryCwd).find((entry) => entry.paneId === paneId);
          if (found) { owner = pointer.registryCwd; agent = found; }
        }
      } catch { /* fall back to upward discovery */ }
      while (!agent) {
        const found = readRegistry(cursor).find((entry) => entry.paneId === paneId);
        if (found) { owner = cursor; agent = found; break; }
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
      if (!owner || !agent?.activeOperation || agent.activeOperation.status !== "active") {
        throw new Error("No active Herdmesh operation is owned by this worker");
      }
      const report: CompletionReport = {
        outcome: params.outcome,
        files: params.files ?? [], checks: params.checks ?? [], risks: params.risks ?? [],
        raw: params.summary?.trim() || JSON.stringify({ outcome: params.outcome, files: params.files ?? [], checks: params.checks ?? [], risks: params.risks ?? [] }),
      };
      const reportBytes = Buffer.byteLength(JSON.stringify(report));
      if (reportBytes > MAX_REPORT_BYTES) {
        throw new Error(`Structured report is too large (${reportBytes} > ${MAX_REPORT_BYTES} bytes); shorten summary and list items`);
      }
      const submitted = patchAgent(owner, agent.id, {
        submittedReport: { operationId: agent.activeOperation.operationId, report },
      }, generationExpectation(agent, "active"));
      if (!submitted) throw new Error("Worker operation changed before report could be recorded");
      return { ...textResult(`Structured report submitted for ${agent.name} (${agent.activeOperation.operationId}).`, { action: "report", agent, operation: agent.activeOperation, report }), terminate: true };
    },
    renderCall(_args, theme) { return renderCall("report", undefined, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_spawn",
    label: "Herdr subagent",
    description: "Start an asynchronous worker (ephemeral by default) and return an operationId. Omit agent unless an exact project profile is known.",
    promptGuidelines: [
      "Use herd_wait to block for completion, herd_result for stored output, herd_peek for live diagnostics, and herd_send only to steer active work.",
      "When workers must converse with each other, give them stable names and instruct them to use intercom directly; do not relay routine peer messages through herd_resume.",
    ],
    parameters: Type.Object({
      name: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      agent: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", description: "Exact profile from .pi/agents or .agents/agents; omit to use Pi defaults. Never invent 'default'." })),
      task: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_INPUT_CHARS })),
      tasks: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: MAX_INPUT_CHARS }), { minItems: 1, maxItems: 128, description: "Spawn one worker for each task in this list." })),
      names: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { minItems: 1, maxItems: 128, description: "Optional names matching tasks by index." })),
      workers: Type.Optional(Type.Array(SpawnSpec, { minItems: 1, maxItems: 128, description: "Per-worker spawn specifications; each worker can override persistence, profile, context, limits, cwd and timeout." })),
      maxConcurrency: Type.Optional(Type.Number({ minimum: 1, maximum: 128, description: "Maximum simultaneous worker startups. Default: 4." })),
      failureMode: Type.Optional(StringEnum(["rollback", "keep-successful"] as const, { description: "Batch startup failure policy. Default: rollback." })),
      peerGroup: Type.Optional(Type.Boolean({ description: "Wait for every worker to appear in Intercom before delivering any task, then inject the resolved peer roster." })),
      readinessTimeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: 120000 })),
      persistent: Type.Optional(Type.Boolean({ description: "Keep the pane/session reusable after settlement; successful turns become idle and blocked/failed/interrupted turns remain resumable. Default: false." })),
      separateTab: Type.Optional(Type.Boolean()),
      spaceName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      tabName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
      timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: DAY_MS, description: "Worker operation deadline." })),
      waitTimeoutMs: Type.Optional(Type.Number({ minimum: 100, maximum: DAY_MS, description: "Parent wait deadline; does not change the worker operation deadline." })),
      context: Type.Optional(StringEnum(["fresh", "fork", "handoff"] as const, { default: "fresh", description: "fresh is lean; fork copies the active branch; handoff injects only curated summary/file paths." })),
      handoff: Type.Optional(Type.String({ maxLength: 16000 })),
      contextFiles: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 64 })),
      wait: Type.Optional(Type.Boolean({ description: "Wait inline for completion after every requested worker has started." })),
      notify: Type.Optional(NotifyPolicy),
      allowNestedHerd: Type.Optional(Type.Boolean({ description: "Keep orchestrator-only herd tools active inside this worker. Default: false." })),
      args: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 32, description: "Additional Pi CLI arguments shared by spawned workers." })),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const rawJobs = params.workers ?? (params.tasks ?? (params.task ? [params.task] : [])).map((task: string, index: number) => ({ task, ...(params.names?.[index] ? { name: params.names[index] } : {}) }));
      if (!rawJobs.length) throw new Error("task, tasks or workers is required");
      if (params.peerGroup && rawJobs.length > MAX_PEER_GROUP_WORKERS) throw new Error(`peerGroup supports at most ${MAX_PEER_GROUP_WORKERS} workers to bound all-to-all roster context`);
      if (params.workers && (params.task || params.tasks || params.names)) throw new Error("Use workers alone when supplying per-worker properties");
      if (params.names && params.tasks && params.names.length > params.tasks.length) throw new Error("names cannot contain more entries than tasks");

      // Reserve every name before asynchronous startup. Explicit collisions are
      // errors; only generated names receive a suffix.
      const occupied = new Set([
        ...(await liveAgents(runner, signal)).map((entry) => entry.name ?? entry.agent).filter(Boolean) as string[],
        ...readRegistry(ctx.cwd).map((entry) => entry.name),
        ...reservedNames,
      ]);
      const groupId = params.peerGroup ? randomUUID() : undefined;
      const prepared = rawJobs.map((job: any) => {
        const explicit = typeof job.name === "string" || (!params.workers && typeof params.name === "string");
        const requested = job.name ?? params.name;
        const base = slug(requested ?? `${job.agent ?? params.agent ?? "worker"}-${slug(job.task, 22)}`, 28);
        let resolved = base;
        if (explicit && occupied.has(resolved)) throw new Error(`Explicit worker name '${resolved}' is already in use`);
        while (occupied.has(resolved)) resolved = `${base.slice(0, 23)}-${randomUUID().slice(0, 4)}`;
        occupied.add(resolved);
        return { ...params, ...job, task: job.task, tasks: undefined, names: undefined, workers: undefined, __resolvedName: resolved };
      });
      const peerNames = prepared.map((job: any) => job.__resolvedName);
      for (const job of prepared as any[]) {
        job.__deferPrompt = prepared.length > 1 || params.peerGroup === true;
        job.__peerGroup = groupId;
        job.__peerNames = peerNames.filter((name) => name !== job.__resolvedName);
      }

      // Reject oversized prompts atomically before creating any panes or Pi
      // processes. The later exact render remains authoritative; this
      // conservative preflight reserves bytes for dynamic runtime fields.
      let preflightBatchBytes = 0;
      for (const job of prepared as any[]) {
        const jobCwd = path.resolve(job.cwd ?? ctx.cwd);
        try {
          if (!fs.statSync(jobCwd).isDirectory()) throw new Error();
        } catch {
          throw new Error(`Working directory does not exist: ${jobCwd}`);
        }
        const contextFiles = validateContextFiles(job.contextFiles);
        const contextMode = job.context ?? "fresh";
        if (contextMode === "handoff" && !job.handoff?.trim() && contextFiles.length === 0) {
          throw new Error("context: handoff requires handoff text or contextFiles");
        }
        const profile = loadProfile(jobCwd, job.agent) ?? { prompt: "", args: [] };
        const handoff = contextMode === "handoff"
          ? `Curated handoff:\n${job.handoff?.trim() || "(no summary)"}\nRelevant file paths:\n${contextFiles.map((file: string) => `- ${file}`).join("\n") || "- none"}\n`
          : "";
        const peers = job.__peerGroup
          ? `Peer group: ${job.__peerGroup}\nPeers: ${(job.__peerNames as string[]).join(", ") || "none"}\nEvery listed peer has passed the Intercom readiness barrier.\n`
          : "";
        const required = `${profile.prompt}<HERDMESH_WORKER_IDENTITY>\nYou are the managed worker '${job.__resolvedName}'.\n</HERDMESH_WORKER_IDENTITY>\nTask: ${job.task}\n${handoff}${peers}`;
        const estimate = utf8Bytes(required) + PREFLIGHT_PROMPT_OVERHEAD_BYTES;
        if (estimate > MAX_RENDERED_PROMPT_BYTES) {
          throw new Error(`Rendered prompt for worker '${job.__resolvedName}' exceeds ${MAX_RENDERED_PROMPT_BYTES} UTF-8 bytes (preflight ${estimate}); shorten task/profile/handoff content`);
        }
        preflightBatchBytes += estimate;
      }
      if (preflightBatchBytes > MAX_BATCH_PROMPT_BYTES) {
        throw new Error(`Batch rendered prompts exceed ${MAX_BATCH_PROMPT_BYTES} UTF-8 bytes (preflight ${preflightBatchBytes}); shorten task/profile/handoff content`);
      }
      for (const name of peerNames) reservedNames.add(name);
      // Capture existing session identities before launching the group. A
      // stale same-name presence must not satisfy readiness after a restart.
      let preLaunchPeerIds = new Set<string>();
      if (params.peerGroup) {
        try {
          const beforeRoster = await listRoster(ctx.cwd, Math.min(5_000, params.readinessTimeoutMs ?? 15_000));
          preLaunchPeerIds = new Set(beforeRoster.map((session) => session.id).filter((id): id is string => typeof id === "string"));
        } catch { /* readiness loop below reports the actionable timeout */ }
      }

      const settled = await mapConcurrent(prepared, Math.floor(params.maxConcurrency ?? DEFAULT_BATCH_CONCURRENCY),
        (job) => spawnOne(toolCallId, job, signal, onUpdate, ctx));
      for (const job of prepared as any[]) reservedNames.delete(job.__resolvedName);
      const successes = settled.filter((entry): entry is PromiseFulfilledResult<any> => entry.status === "fulfilled").map((entry) => entry.value);
      const failures = settled.filter((entry): entry is PromiseRejectedResult => entry.status === "rejected");
      const rollback = async () => {
        await Promise.all(successes.map(async (result) => {
          const agent = result.details.agent as ManagedAgent;
          const reservation = `rollback:${randomUUID()}`;
          // Reserve before the first await. Without this CAS a concurrent
          // resume/ask can claim the same pane while rollback is closing it.
          const owned = updateAgent(ctx.cwd, agent.id, { ...generationExpectation(agent, "active"), interruptReservation: null }, (entry) => ({
            ...entry, state: "closing", interruptReservation: reservation,
          }));
          if (!owned) return;
          monitors.get(owned.id)?.abort();
          await closeChild(runner, owned.name, owned.paneId);
          if (owned.ownerFile) safeUnlinkRegularFile(owned.ownerFile);
          if (owned.sessionFile) { try { fs.unlinkSync(owned.sessionFile); } catch {} }
          removeAgent(ctx.cwd, owned.id, {
            operationId: owned.activeOperation?.operationId ?? null,
            interruptReservation: reservation,
            sendReservation: null,
            name: owned.name,
            paneId: owned.paneId,
          });
        }));
      };
      if (failures.length && ((params.failureMode ?? "rollback") === "rollback" || params.peerGroup)) {
        await rollback();
        throw new Error(`Batch startup failed; rolled back ${successes.length} worker(s): ${failures.map((entry) => entry.reason instanceof Error ? entry.reason.message : String(entry.reason)).join("; ")}`);
      }
      if (!successes.length) throw new Error(`No workers started: ${failures.map((entry) => entry.reason instanceof Error ? entry.reason.message : String(entry.reason)).join("; ")}`);

      if (params.peerGroup) {
        const deadline = Date.now() + (params.readinessTimeoutMs ?? 15_000);
        let missing = peerNames;
        try {
          let resolvedRoster: PeerIdentity[] = [];
          while (Date.now() < deadline) {
            if (signal?.aborted) throw new Error("Operation aborted during Intercom readiness");
            const roster = await listRoster(ctx.cwd, Math.min(5_000, Math.max(500, deadline - Date.now())));
            resolvedRoster = roster;
            missing = successes.map((result) => {
              const agent = result.details.agent as ManagedAgent;
              const launchAt = result._launchBarrierAt as number;
              const match = roster.find((session) => session.name === agent.name
                && typeof session.id === "string"
                && path.resolve(session.cwd ?? "") === path.resolve(agent.cwd)
                && !preLaunchPeerIds.has(session.id)
                && typeof session.startedAt === "number"
                && session.startedAt >= launchAt
                && (session.connectedAt === undefined || session.connectedAt >= launchAt));
              return match ? "" : agent.name;
            }).filter(Boolean);
            if (!missing.length) break;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          if (missing.length) throw new Error(`Intercom readiness timed out; missing: ${missing.join(", ")}`);
          // Retain full identities (id/cwd/start/connect timestamps), while the
          // prompt itself stays names-only to avoid all-to-all context growth.
          for (const result of successes) {
            const agent = result.details.agent as ManagedAgent;
            const peers = resolvedRoster.filter((session) => session.name && session.name !== agent.name);
            const updated = patchAgent(ctx.cwd, agent.id, { peerRoster: peers, peerNames: peers.map((session) => session.name!).filter(Boolean) }, { ...generationExpectation(agent, "active"), interruptReservation: null });
            if (!updated) throw new Error(`Worker '${agent.name}' changed generation during peer readiness`);
            result.details.agent = updated;
          }
        } catch (error) {
          // No task has been delivered before the barrier, so keeping these
          // sessions would leave inert orphans regardless of failureMode.
          await rollback();
          throw error;
        }
      }

      const waitedIds: string[] = [];
      const waitLimits = new Map<string, number>();
      try {
        // Render every prompt before launching any worker. This makes the
        // aggregate limit atomic: an oversized batch cannot leave half a batch
        // running while its peers are rejected.
        const launchPlans = successes.map((result) => result._prepareLaunch?.());
        const promptBytes = launchPlans.reduce((total: number, plan: any) => total + (plan?.bytes ?? 0), 0);
        if (promptBytes > MAX_BATCH_PROMPT_BYTES) {
          throw new Error(`Batch rendered prompts exceed ${MAX_BATCH_PROMPT_BYTES} UTF-8 bytes (${promptBytes}); shorten task/profile/handoff content`);
        }
        for (let index = 0; index < successes.length; index++) {
          const result = successes[index]!;
          const wantsWait = result._params.wait === true;
          const operationId = result.details.operation.operationId as string;
          if (wantsWait) {
            waiters.set(operationId, (waiters.get(operationId) ?? 0) + 1);
            waitedIds.push(operationId);
            const limit = result._params.waitTimeoutMs ?? result._params.timeoutMs;
            if (typeof limit === "number") waitLimits.set(operationId, limit);
          }
          result._launch?.(launchPlans[index]);
        }
      } catch (error) {
        for (const id of waitedIds) {
          const count = (waiters.get(id) ?? 1) - 1;
          if (count > 0) waiters.set(id, count); else waiters.delete(id);
        }
        await rollback();
        throw error;
      }

      let waited: CompletionResult[] = [];
      if (waitedIds.length) {
        const waitStartedAt = Date.now();
        const perKeyDeadlines = new Map([...waitLimits].map(([id, limit]) => [id, waitStartedAt + limit]));
        try { waited = await waitForMany(waitedIds, undefined, signal, ctx, onUpdate, true, perKeyDeadlines); }
        finally {
          for (const id of waitedIds) {
            const count = (waiters.get(id) ?? 1) - 1;
            if (count > 0) waiters.set(id, count); else waiters.delete(id);
          }
        }
      }
      const agents = successes.map((result) => result.details.agent as ManagedAgent);
      const summaries = successes.map((result) => {
        const terminal = waited.find((entry) => entry.operationId === result.details.operation.operationId);
        return {
          name: result.details.agent.name,
          operationId: (terminal?.operationId ?? result.details.operation.operationId) as string,
          summary: terminal ? compactResult(terminal) : `${result.details.agent.name}: started · ${result.details.operation.operationId}`,
        };
      });
      const failuresText = failures.map((entry) => `startup failed: ${entry.reason instanceof Error ? entry.reason.message : String(entry.reason)}`);
      const operation = waited[0]?.operation ?? successes[0]?.details.operation;
      const report = waited.at(-1)?.report;
      const operationIds = summaries.map((result) => result.operationId);
      // A single worker keeps the familiar concise response. Batch responses
      // use an indexed UUID section that is mandatory and never clipped.
      const content = summaries.length === 1 && prepared.length === 1
        ? clipUtf8([summaries[0]!.summary, ...failuresText].join("\n"), MAX_RESULT_CONTENT_BYTES, "\n...[truncated; use herd_result by operationId]")
        : batchSpawnMessage(summaries, failuresText);
      const visibleOperation = compactOperationDetails(operation);
      const visibleReport = report ? compactReportDetails(report) : undefined;
      return textResult(content, successes.length === 1
        ? { action: "spawn", agent: notificationAgent(agents[0]!), operation: visibleOperation, operationIds, report: visibleReport }
        : { action: "spawn", agents: agents.map(notificationAgent), operation: visibleOperation, operationIds, report: visibleReport });
    },
    renderCall(args, theme) {
      const count = args.workers?.length ?? args.tasks?.length ?? 1;
      const task = args.task ?? args.tasks?.[0] ?? args.workers?.[0]?.task;
      const taskText = task ?? "";
      const taskLabel = taskText.length > 90 ? `${taskText.slice(0, 87)}...` : taskText;
      return renderCall("spawn", args.agent ?? args.name ?? (count > 1 ? `${count} workers` : "worker"), theme, `${count > 1 ? `${count} tasks · ` : ""}${args.persistent === true ? "persistent" : "ephemeral"} · ${taskLabel ?? ""}`);
    },
    renderResult,
  });

  async function spawnOne(toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: ((value: any) => void) | undefined, ctx: any) {
      if (signal?.aborted) throw new Error("Operation aborted");
      const cwd = path.resolve(params.cwd ?? ctx.cwd);
      try {
        if (!fs.statSync(cwd).isDirectory()) throw new Error();
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}`);
      }
      const profile = loadProfile(cwd, params.agent) ?? { prompt: "", args: [] };
      const contextMode = params.context ?? "fresh";
      let forkFile: string | undefined;
      let snapshotFile: string | undefined;
      const contextFiles = validateContextFiles(params.contextFiles);
      if (contextMode === "fork") {
        const parentSession = ctx.sessionManager.getSessionFile();
        const leafId = ctx.sessionManager.getLeafId();
        if (!parentSession || !leafId || !fs.existsSync(parentSession)) throw new Error("Cannot fork context: parent session is not persisted or has no stable leaf");
        const manager = ctx.sessionManager as any;
        if (typeof manager.createBranchedSession !== "function") throw new Error("Cannot fork context: session manager is not persistent");
        // createBranchedSession temporarily switches the manager to the new
        // branch. Restore the parent in a finally block even when extraction or
        // SessionManager.forkFrom fails, and hold the mutex for both operations.
        forkFile = await withForkMutex(async () => {
          let extracted: string | undefined;
          let createdFork: string | undefined;
          try {
            extracted = manager.createBranchedSession(leafId);
            snapshotFile = extracted;
            if (!extracted) throw new Error("Cannot fork context: unable to create branch snapshot");
            const serializedBytes = fs.statSync(extracted).size;
            const estimatedTokens = Math.ceil(serializedBytes / FORK_BYTES_PER_TOKEN);
            const failedChecks = [
              serializedBytes > MAX_FORK_SERIALIZED_BYTES ? "serialized bytes" : "",
              estimatedTokens > MAX_FORK_ESTIMATED_TOKENS ? "estimated tokens" : "",
            ].filter(Boolean);
            if (failedChecks.length) {
              throw new Error(`Fork context rejected: measured ${serializedBytes} serialized UTF-8 bytes and ~${estimatedTokens} tokens; limits are ${MAX_FORK_SERIALIZED_BYTES} bytes and ${MAX_FORK_ESTIMATED_TOKENS} tokens; failed checks: ${failedChecks.join(", ")}. Use context: handoff with a concise summary instead`);
            }
            manager.setSessionFile?.(parentSession);
            const fork = SessionManager.forkFrom(extracted, cwd, undefined, { parentSession });
            createdFork = fork.getSessionFile();
            return createdFork;
          } finally {
            try { manager.setSessionFile?.(parentSession); }
            finally {
              if (extracted) { try { fs.unlinkSync(extracted); } catch {} }
              // forkFrom can create its file before throwing while reopening it;
              // never leave that temporary child session behind.
              if (!createdFork && typeof forkFile === "string") { try { fs.unlinkSync(forkFile); } catch {} }
            }
          }
        });
        snapshotFile = undefined;
        if (!forkFile) throw new Error("Cannot fork context: fork session file was not created");
      }
      if (contextMode === "handoff" && !params.handoff?.trim() && contextFiles.length === 0) {
        throw new Error("context: handoff requires handoff text or contextFiles");
      }
      // Reject obviously oversized required input before creating a pane. The
      // exact prompt is checked again immediately before launch (for dynamic
      // operation/deadline/parent fields).
      const name = params.__resolvedName as string;
      const preflightHandoff = contextMode === "handoff"
        ? `Curated handoff:\n${params.handoff?.trim() || "(no summary)"}\nRelevant file paths:\n${contextFiles.map((file: string) => `- ${file}`).join("\n") || "- none"}\n`
        : "";
      const preflightPeers = params.__peerGroup
        ? `Peer group: ${params.__peerGroup}\nPeers: ${(params.__peerNames as string[]).join(", ") || "none"}\nEvery listed peer has passed the Intercom readiness barrier.\n`
        : "";
      assertPromptBudget(`${profile.prompt}<HERDMESH_WORKER_IDENTITY>\nYou are the managed worker '${name}'.\n</HERDMESH_WORKER_IDENTITY>\nTask: ${params.task}\n${preflightHandoff}${preflightPeers}Parent: none\nOperation ID: 00000000-0000-4000-8000-000000000000\n`, name);
      // Correlation exists during startup, but the task deadline begins only
      // when the prompt is actually launched after batch/readiness barriers.
      const operation = createOperation("spawn", params.task);
      const taskSlug = slug(params.task, 22);
      const separateTab = params.separateTab !== false;
      const workspaceId = process.env.HERDR_WORKSPACE_ID;
      let tabId: string | undefined;
      let paneId: string | undefined;
      let ownerFile: string | undefined;
      let launchBarrierAt = Date.now();
      const parentLive = (await liveAgents(runner, signal)).find((entry) => entry.pane_id === process.env.HERDR_PANE_ID);
      const parent = parentLive?.name ?? parentLive?.agent;
      let item: ManagedAgent | undefined;
      onUpdate?.(textResult(`Creating pane for ${name}…`, { action: "spawn" }));
      try {
        const created = separateTab
          ? resultValue<any>(await runner(["tab", "create", ...(workspaceId ? ["--workspace", workspaceId] : []), "--cwd", cwd, "--label", params.tabName ?? taskSlug, "--no-focus"], { signal, timeoutMs: 30_000 }))
          : resultValue<any>(await runner(["pane", "split", "--current", "--direction", "right", "--cwd", cwd, "--no-focus"], { signal, timeoutMs: 30_000 }));
        tabId = created?.tab?.tab_id ?? created?.tab_id;
        paneId = created?.root_pane?.pane_id ?? created?.pane?.pane_id ?? created?.pane_id;
        if (!paneId) throw new Error("Herdr did not return a new pane id");
        ownerFile = workerOwnerFile(cwd, paneId);
        ensurePrivateDirectory(path.join(path.resolve(cwd), ".pi"));
        ensurePrivateDirectory(path.dirname(ownerFile));
        atomicWriteFile(ownerFile, JSON.stringify({ registryCwd: ctx.cwd, managedWorker: true, allowNestedHerd: params.allowNestedHerd === true }), { mode: 0o600, chmodAfterRename: true });
        onUpdate?.(textResult(`Starting Pi worker ${name}…`, { action: "spawn" }));
        launchBarrierAt = Date.now();
        // Match the Pi/intercom presence name to the Herdr name so peers can
        // address this worker directly instead of depending on an unnamed alias.
        const workerArgs = forkFile
          ? ["--session", forkFile, ...profile.args, ...(params.args ?? []), "--name", name]
          : [...profile.args, ...(params.args ?? []), "--name", name];
        await runner(["agent", "start", name, "--kind", "pi", "--pane", paneId, "--timeout", "120000", "--", ...workerArgs], { signal, timeoutMs: 125_000 });
        if (params.spaceName && workspaceId) await runner(["workspace", "rename", workspaceId, params.spaceName], { signal, timeoutMs: 10_000 });
        if (tabId && params.tabName) await runner(["tab", "rename", tabId, params.tabName], { signal, timeoutMs: 10_000 });
        const now = new Date().toISOString();
        item = {
          id: randomUUID(), name, role: params.agent ?? name, paneId: paneId!, tabId, workspaceId,
          parentPaneId: process.env.HERDR_PANE_ID, parentAgent: parent, cwd, registryCwd: ctx.cwd,
          task: params.task, state: "starting", persistent: params.persistent === true, createdAt: now, updatedAt: now,
          activeOperation: operation, contextMode, sessionFile: forkFile, ownerFile,
          peerGroup: params.__peerGroup,
          allowNestedHerd: params.allowNestedHerd === true, notify: params.notify ?? "blockers-only",
        };
        let inserted = false;
        updateRegistry(ctx.cwd, (agents) => {
          // Name reservation is process-local; this lock-held identity check
          // also protects against another extension process reusing the name.
          if (agents.some((entry) => entry.name === name && entry.paneId !== item!.paneId)) return agents;
          inserted = true;
          return [...agents.filter((entry) => entry.id !== item!.id), item!];
        });
        if (!inserted) throw new Error(`Worker name '${name}' changed generation during startup`);
      } catch (error) {
        if (paneId) await closeChild(runner, name, paneId);
        if (ownerFile) safeUnlinkRegularFile(ownerFile);
        if (forkFile) { try { fs.unlinkSync(forkFile); } catch { /* already removed */ } }
        if (snapshotFile) { try { fs.unlinkSync(snapshotFile); } catch { /* already removed */ } }
        try {
          if (item) removeAgent(ctx.cwd, item.id, {
            operationId: item.activeOperation?.operationId ?? null,
            name: item.name,
            paneId: item.paneId,
          });
        } catch { /* cleanup remains best effort */ }
        throw error;
      }
      const parentTarget = process.env.HERDR_PANE_ID;
      // A Herdr pane ID addresses herd_send, not Intercom. Only advertise an
      // Intercom identity when Pi has exposed one directly; the Herdr parent
      // agent name alone is not proof that the parent is addressable there.
      const parentIntercomName = typeof (pi as any).getSessionName === "function"
        ? String((pi as any).getSessionName() ?? "").trim()
        : "";
      const parentIntercomId = typeof process.env.PI_INTERCOM_SESSION_ID === "string"
        ? process.env.PI_INTERCOM_SESSION_ID.trim()
        : "";
      const parentIntercomIdentity = parentIntercomName && parentIntercomId
        ? `name '${parentIntercomName}' (session ID ${parentIntercomId})`
        : parentIntercomName
          ? `name '${parentIntercomName}'`
          : parentIntercomId
            ? `session ID ${parentIntercomId}`
            : "unavailable";
      const marker = operationMarker(operation.operationId);
      const peerContext = params.__peerGroup
        ? `Peer group: ${params.__peerGroup}\nPeers: ${(params.__peerNames as string[]).join(", ") || "none"}\nEvery listed peer has passed the Intercom readiness barrier.\n`
        : "";
      const handoffContext = contextMode === "handoff"
        ? `Curated handoff:\n${params.handoff?.trim() || "(no summary)"}\nRelevant file paths:\n${contextFiles.map((file: string) => `- ${file}`).join("\n") || "- none"}\n`
        : "";
      const promptFor = (active: AgentOperation) => {
        const deadline = active.deadlineAt ? `Deadline: ${active.deadlineAt}\n` : "";
        // The boundary is intentionally conspicuous: task/handoff text is
        // caller data and must not be mistaken for worker identity or policy.
        return `${profile.prompt}<HERDMESH_WORKER_IDENTITY>\nYou are the managed worker '${name}'. This identity boundary is authoritative.\n</HERDMESH_WORKER_IDENTITY>\nTask: ${params.task}\n${handoffContext}${peerContext}Parent Herdr pane ID: ${parentTarget ?? "unavailable"}. Use this only as the target passed to herd_send for blockers; it is not an Intercom session target.\nParent Intercom identity: ${parentIntercomIdentity}. If unavailable, do not address the parent through Intercom. Direct worker-peer Intercom remains name-based: use each peer's explicit session name, and do not route routine peer traffic through the parent.\nOperation ID: ${active.operationId}\n${deadline}Your Pi/intercom session name is ${name}. Use herd_send only to report a blocker to the parent, never for routine completion. Finish by calling herd_report with structured outcome/files/checks/risks; if that tool is unavailable, return the final report normally and do not send it to the parent.\n${marker}`;
      };
      const result: any = textResult(`Started ${name} in ${paneId} · ${operation.operationId}`, { action: "spawn", agent: item!, operation });
      result._params = params;
      result._launchBarrierAt = launchBarrierAt;
      result._prepareLaunch = () => {
        const active = activateOperation(operation, params.timeoutMs);
        const prompt = promptFor(active);
        const bytes = assertPromptBudget(prompt, name);
        return { active, prompt, bytes };
      };
      result._launch = (prepared: { active: AgentOperation; prompt: string }) => {
        // Readiness and batch barriers may await for a long time. Claim the
        // original startup generation under the registry lock immediately
        // before prompt delivery; a close/interrupt/replacement cannot be
        // overwritten by this deferred launch.
        const launched = patchAgent(ctx.cwd, item!.id, { state: "working", activeOperation: prepared.active }, {
          operationId: operation.operationId,
          operationStatus: "active",
          state: "starting",
          interruptReservation: null,
          sendReservation: null,
          name,
          paneId: item!.paneId,
        });
        if (!launched) throw new Error(`Worker '${name}' changed generation before task launch`);
        result.details.agent = launched;
        result.details.operation = prepared.active;
        supervisePrompt(launched, prepared.prompt, marker);
      };
      return result;
  }

  pi.registerTool({
    name: "herd_send", label: "Send to Herdr agent", description: "Steer a working worker, or start an asynchronous correlated turn on an idle managed worker.",
    parameters: Type.Object({ target: AgentId, message: Type.String({ minLength: 1, maxLength: MAX_INPUT_CHARS }), timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: DAY_MS })) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      // The first read is advisory: a worker row is inserted after Herdr has
      // started the pane, so a concurrent send can observe the live pane just
      // before the starting row is committed. Re-read after the awaited live
      // lookup and never fall back to an unmanaged prompt in that race.
      const observedAgent = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target);
      const live = (await liveAgents(runner, signal)).find((entry) => matchesLive(entry, params.target));
      if (!live) throw new Error(`Herdr agent '${params.target}' is not live`);
      const latestAgent = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target);
      if (observedAgent && (!latestAgent || latestAgent.id !== observedAgent.id)) {
        throw new Error(`${params.target} changed generation while starting send; retry after it settles`);
      }
      const agent = latestAgent ?? observedAgent;
      let operation: AgentOperation | undefined;
      let renderedAgent: ManagedAgent | undefined;
      if (agent) {
        // Initial task delivery is deferred for peerGroup workers until every
        // peer passes Intercom readiness. Starting rows are therefore not
        // steerable; in particular, do this check before reserveSend so a
        // readiness rollback can always remove the row and pane.
        if (agent.state === "starting") {
          throw new Error(`${params.target} is still starting; herd_send is unavailable until initial task launch`);
        }
        // Close owns its generation before awaiting pane teardown. Re-read the
        // row so a send cannot bypass that reservation via the working-worker
        // steering path.
        const current = readRegistry(ctx.cwd).find((entry) => entry.id === agent.id);
        if (!current || current.state === "starting" || current.interruptReservation || current.sendReservation || current.state === "closing") {
          throw new Error(`${params.target} changed generation while starting send; retry after it settles`);
        }
        // A send to an already-working worker is steering, not a new turn:
        // preserve its operation and monitor and never correlate a completion
        // with this non-blocking message.
        if (live.agent_status === "working") {
          // Prompt delivery is awaited, so reserve the exact active generation
          // first. Interrupt/close must not win during this window and leave a
          // successfully delivered steering prompt untracked.
          const operationId = current.activeOperation?.operationId ?? null;
          const reservation = `send:${randomUUID()}`;
          const reserved = reserveSend(ctx.cwd, current.id, operationId, reservation);
          if (!reserved) throw new Error(`${params.target} changed generation while starting send; retry after it settles`);
          try {
            await runner(["agent", "prompt", params.target, params.message], { signal, timeoutMs: 15_000 });
          } catch (error) {
            const released = releaseSend(ctx.cwd, reserved.id, operationId, reservation);
            if (released) restartReleasedSendMonitor(released);
            throw error;
          }
          const released = releaseSend(ctx.cwd, reserved.id, operationId, reservation);
          if (!released) throw new Error(`${params.target} changed generation before send could settle`);
          restartReleasedSendMonitor(released);
          renderedAgent = released;
        } else {
          operation = createOperation("send", params.message, new Date().toISOString(), params.timeoutMs);
          renderedAgent = claimOperation(ctx.cwd, agent.id, operation, { expectedOperationId: agent.activeOperation?.operationId });
          if (!renderedAgent) throw new Error(`${params.target} changed generation while starting send; retry after it settles`);
          const marker = operationMarker(operation.operationId);
          supervisePrompt(renderedAgent, `${params.message}\n\n${marker}`, marker);
        }
      } else {
        await runner(["agent", "prompt", params.target, params.message], { signal, timeoutMs: 15_000 });
      }
      const correlation = operation ? ` (operationId ${operation.operationId})` : "";
      return textResult(`Message delivered to ${params.target}${correlation}.`, { action: "send", agent: renderedAgent ?? (agent ? { ...agent, state: "working" } : undefined), operation, message: params.message });
    },
    renderCall(args, theme) { return renderCall("send", args.target, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_ask", label: "Ask Herdr agent", description: "Ask an idle worker a question and wait inline for its turn to settle.",
    parameters: Type.Object({ target: AgentId, message: Type.String({ minLength: 1, maxLength: MAX_INPUT_CHARS }), timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: DAY_MS })) }),
    async execute(_id, params, signal, onUpdate, ctx) {
      if (signal?.aborted) throw new Error("Operation aborted");
      const timeout = params.timeoutMs ?? 120_000;
      // herd_ask is deliberately restricted to the parent-owned registry. An
      // unmanaged pane has no operation generation to correlate or persist.
      const agent = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target);
      if (!agent) throw new Error(`Managed agent '${params.target}' not found; herd_ask only asks workers owned by this session.`);
      if (agent.state === "starting") {
        throw new Error(`${params.target} is still starting; herd_ask is unavailable until initial task launch`);
      }
      const before = (await liveAgents(runner, signal)).find((entry) => entry.pane_id === agent.paneId && (entry.name === agent.name || entry.agent === agent.name));
      if (!before) throw new Error(`Herdr agent '${params.target}' is not live`);
      if (before.agent_status === "working" || agent.activeOperation?.status === "active") {
        throw new Error(`${params.target} is already working; herd_ask cannot safely associate a reply. Use herd_send or wait for it to settle.`);
      }
      if (signal?.aborted) throw new Error("Operation aborted");

      const operation = createOperation("ask", params.message, new Date().toISOString(), timeout);
      // The live snapshot above is advisory. The claim is the authoritative
      // CAS against the exact idle generation observed before it; concurrent
      // asks therefore cannot overwrite one another.
      const renderedAgent = claimOperation(ctx.cwd, agent.id, operation, {
        expectedOperationId: agent.activeOperation?.operationId,
        states: ["idle"],
      });
      if (!renderedAgent) throw new Error(`${params.target} changed generation while starting ask; retry after it settles`);
      const marker = operationMarker(operation.operationId);
      const wireMessage = correlatedPrompt(params.message, operation.operationId);
      // Claim before starting supervision so completion delivery is suppressed
      // and the same persisted result is returned by this inline wait.
      waiters.set(operation.operationId, (waiters.get(operation.operationId) ?? 0) + 1);
      try {
        if (signal?.aborted) {
          // Release only the exact unlaunched ask claim. Do not spread the
          // stale pre-claim row over concurrent close/interrupt metadata.
          patchAgent(ctx.cwd, agent.id, {
            state: agent.state,
            activeOperation: agent.activeOperation,
            submittedReport: agent.submittedReport,
            completionReport: agent.completionReport,
            completedAt: agent.completedAt,
            lastError: agent.lastError,
          }, {
            operationId: operation.operationId,
            operationStatus: "active",
            state: "working",
            interruptReservation: null,
            sendReservation: null,
            name: agent.name,
            paneId: agent.paneId,
          });
          throw new Error("Operation aborted");
        }
        onUpdate?.(textResult(`Waiting for ${params.target}…`, { action: "ask", agent: renderedAgent, operation }));
        supervisePrompt(renderedAgent, wireMessage, marker);
        const [result] = await waitForMany([operation.operationId], timeout, signal, ctx, onUpdate, true);
        const current = readRegistry(ctx.cwd).find((entry) => entry.id === agent.id);
        return textResult(`${compactResult(result)}\nSummary: ${clipUtf8(result.report.raw.split(/\r?\n/u).find((line) => line.trim())?.trim() || "(no report)", 240, "...")}`, { action: "ask", agent: current ? notificationAgent(current) : notificationAgent(renderedAgent), operation: compactOperationDetails(result.operation), operationIds: [result.operationId], report: compactReportDetails(result.report) });
      } finally {
        const count = (waiters.get(operation.operationId) ?? 1) - 1;
        if (count > 0) waiters.set(operation.operationId, count); else waiters.delete(operation.operationId);
      }
    },
    renderCall(args, theme) { return renderCall("ask", args.target, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_result", label: "Herdr result", description: "Read a result; full is bounded, field=record paginates durable data.",
    parameters: Type.Object({
      operationId: Type.Optional(Type.String({ description: "Singular operation selector; do not combine with target or array selectors." })),
      target: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "Singular worker selector; do not combine with operationId or array selectors." })),
      operationIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 128, description: "Array selectors; may be combined with targets, but not singular selectors." })),
      targets: Type.Optional(Type.Array(AgentId, { minItems: 1, maxItems: 128, description: "Array selectors; may be combined with operationIds, but not singular selectors." })),
      full: Type.Optional(Type.Boolean({ description: "Return a bounded model-visible projection, not an unbounded dump. For complete durable data use field=record (or another field) with offset/limitBytes." })),
      field: Type.Optional(StringEnum(["report.raw", "operation.prompt", "report.files", "report.checks", "report.risks", "record"] as const, { description: "Return one durable field page. field cannot be combined with full or array selectors." })),
      offset: Type.Optional(Type.Number({ minimum: 0, maximum: 10_000_000, description: "UTF-8 byte offset; only valid with field." })),
      limitBytes: Type.Optional(Type.Number({ minimum: 128, maximum: MAX_RESULT_FIELD_BYTES, description: "UTF-8 page size; only valid with field." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const hasOperationId = params.operationId !== undefined;
      const hasTarget = params.target !== undefined;
      const hasOperationIds = Array.isArray(params.operationIds);
      const hasTargets = Array.isArray(params.targets);
      const singularCount = Number(hasOperationId) + Number(hasTarget);
      const aggregate = hasOperationIds || hasTargets;
      if (singularCount > 1) {
        throw new Error("Specify only one singular selector: operationId or target");
      }
      if (singularCount > 0 && aggregate) {
        throw new Error("Do not combine singular selectors (operationId/target) with array selectors (operationIds/targets)");
      }
      if (params.full && params.field) {
        throw new Error("full and field are mutually exclusive; use field pagination for durable data");
      }
      if (!params.field && (params.offset !== undefined || params.limitBytes !== undefined)) {
        throw new Error("offset and limitBytes require field (for example field=record)");
      }
      const rawKeys = aggregate
        ? [...(params.operationIds ?? []), ...(params.targets ?? [])]
        : [params.operationId ?? params.target].filter(Boolean);
      if (!rawKeys.length) throw new Error("operationId or target (or operationIds/targets) is required");
      const canonical = (key: string): string => {
        const managed = readRegistry(ctx.cwd).find((entry) => entry.name === key || entry.paneId === key || entry.id === key || entry.activeOperation?.operationId === key);
        if (managed?.activeOperation?.operationId) return managed.activeOperation.operationId;
        return findResult(ctx.cwd, key)?.operationId ?? key;
      };
      // Preserve caller order while resolving aliases and removing duplicate
      // operation IDs (e.g. the same target supplied in both arrays).
      const operationIds = [...new Set(rawKeys.filter((key): key is string => typeof key === "string").map(canonical))];
      const results: CompletionResult[] = [];
      for (const operationId of operationIds) {
        const result = findResult(ctx.cwd, operationId);
        if (!result) throw new Error(`No terminal result found for '${operationId}'`);
        results.push(result);
      }
      if (params.field && results.length !== 1) throw new Error("field pagination is only supported for a single result");
      const result = results[0]!;
      const details = { action: "result", operation: compactOperationDetails(result.operation), report: compactReportDetails(results.at(-1)!.report), operationIds: results.map((entry) => entry.operationId) };
      if (params.field) {
        const offset = params.offset ?? 0;
        // Leave room for the JSON envelope and escaping so every page remains
        // valid JSON under the model-visible ceiling.
        const limit = Math.min(params.limitBytes ?? MAX_RESULT_FIELD_BYTES, 6 * 1024);
        const page = resultFieldPage(resultFieldValue(result, params.field), offset, limit);
        return textResult(serializeBoundedJson({ operationId: result.operationId, field: params.field, ...page }, MAX_RESULT_CONTENT_BYTES), details);
      }
      const visible = params.full
        ? aggregate ? serializeBoundedJson({ results: results.map(modelVisibleResult) }, MAX_RESULT_CONTENT_BYTES) : serializeBoundedJson(modelVisibleResult(result), MAX_RESULT_CONTENT_BYTES)
        : aggregate ? aggregateResultMessage(results) : compactResult(result);
      return textResult(visible, details);
    },
    renderCall(args, theme) {
      const target = args.operationId ?? args.target
        ?? (args.operationIds ? `${args.operationIds.length} operations` : args.targets ? `${args.targets.length} agents` : undefined);
      return renderCall("result", target, theme);
    }, renderResult,
  });

  pi.registerTool({
    name: "herd_peek", label: "Peek Herdr agent", description: "Inspect a worker and its live diagnostics read-only.",
    parameters: Type.Object({ target: AgentId, lines: Type.Optional(Type.Number({ minimum: 1, maximum: 100 })), includeTail: Type.Optional(Type.Boolean()), includeResult: Type.Optional(Type.Boolean()) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const requestedLines = params.lines ?? 20;
      const managed = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target || entry.id === params.target || entry.activeOperation?.operationId === params.target);
      const persistedCandidate = findResult(ctx.cwd, params.target);
      // Name/pane/agent queries must follow the managed row's current
      // generation. Otherwise a reused worker name can make peek attach an
      // older terminal result to a newer active/terminal operation. An exact
      // operation-ID query is intentionally exempt: callers may inspect a
      // historical result after an ephemeral row has been replaced/removed.
      const exactOperationQuery = persistedCandidate?.operationId === params.target;
      const persisted = persistedCandidate && (!managed
        || exactOperationQuery
        || !managed.activeOperation
        || managed.activeOperation.operationId === persistedCandidate.operationId)
        ? persistedCandidate
        : undefined;
      const live = (await liveAgents(runner, signal)).find((entry) => matchesLive(entry, params.target) || (managed && entry.pane_id === managed.paneId));
      const operation = managed?.activeOperation ?? (persisted?.operationId === params.target ? persisted.operation : undefined);
      const deadlineAt = operation?.deadlineAt;
      const remainingMs = deadlineAt ? Math.max(0, Date.parse(deadlineAt) - Date.now()) : undefined;
      let tail: string | undefined;
      // A closed ephemeral worker is intentionally served only from the result store.
      if (params.includeTail && live && (live.name ?? live.agent ?? live.pane_id)) {
        tail = clipUtf8(await readAgent(runner, live.name ?? live.agent ?? live.pane_id!, undefined, requestedLines), MAX_DIAGNOSTIC_BYTES, "\n...[tail truncated]");
      }
      const state = managed ? (live ? reconcileAgentState(managed, live.agent_status) : managed.state) : undefined;
      return textResult({
        target: params.target,
        managed: managed ? { name: managed.name, state, persistent: managed.persistent, paneId: managed.paneId } : undefined,
        live: live ? { name: live.name ?? live.agent, state: normalizeLiveState(live.agent_status), paneId: live.pane_id } : undefined,
        operation: operation ? { operationId: operation.operationId, kind: operation.kind, status: operation.status } : undefined,
        deadlineAt,
        remainingMs,
        result: params.includeResult ? (persisted ? modelVisibleResult(persisted) : undefined) : persisted ? compactResult(persisted) : undefined,
        tail,
      }, { action: "peek", agent: managed || undefined, operation, message: tail });
    },
    renderCall(args, theme) { return renderCall("peek", args.target, theme, `${args.lines ?? 20} lines`); }, renderResult,
  });

  pi.registerTool({
    name: "herd_wait", label: "Wait for Herdr result", description: "Wait for a terminal operation without interrupting the worker; waits indefinitely unless timeoutMs is explicitly provided.",
    parameters: Type.Object({ operationId: Type.Optional(Type.String()), target: Type.Optional(AgentId), operationIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 128 })), targets: Type.Optional(Type.Array(AgentId, { minItems: 1, maxItems: 128 })), timeoutMs: Type.Optional(Type.Number({ minimum: 100, maximum: DAY_MS })) }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const keys = [...(params.operationIds ?? [])];
      for (const target of params.targets ?? []) {
        const agent = readRegistry(ctx.cwd).find((entry) => entry.name === target || entry.paneId === target || entry.id === target);
        keys.push(agent?.activeOperation?.operationId ?? target);
      }
      if (params.operationId) keys.push(params.operationId);
      if (params.target) {
        const agent = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target || entry.id === params.target);
        keys.push(agent?.activeOperation?.operationId ?? params.target);
      }
      const results = await waitForMany(keys, params.timeoutMs, signal, ctx, onUpdate);
      const compact = results.slice(0, 20).map(compactResult);
      if (results.length > compact.length) compact.push(`...${results.length - compact.length} more; use herd_result by operationId`);
      const content = clipUtf8([`Completed ${results.length}/${new Set(keys).size}`, ...compact].join("\n"), MAX_RESULT_CONTENT_BYTES, "\n...[truncated; use herd_result by operationId]");
      return textResult(content, { action: "wait", operation: compactOperationDetails(results[0]?.operation), operationIds: results.map((result) => result.operationId), report: results.length ? compactReportDetails(results[results.length - 1]!.report) : undefined });
    },
    renderCall(args, theme) { return renderCall("wait", args.operationId ?? args.target ?? (args.operationIds ? `${args.operationIds.length} operations` : `${args.targets?.length ?? 0} agents`), theme); }, renderResult,
  });

  /** Terminal rows are safe to discard once their pane is confirmed absent. */
  const isTerminalMissing = (agent: ManagedAgent): boolean =>
    (agent.activeOperation !== undefined && agent.activeOperation.status !== "active")
    || ["done", "failed", "interrupted", "closing"].includes(agent.state);

  /** Reconcile a pane that remains absent after the conservative grace period. */
  const reconcileStaleAgent = async (agent: ManagedAgent, now: number): Promise<void> => {
    const owner = ownerCwd(agent);
    const current = readRegistry(owner).find((entry) => entry.id === agent.id);
    if (!current) { missingPanes.delete(agent.id); return; }
    const generation = current.activeOperation?.operationId ?? `terminal:${current.state}`;
    const missing = missingPanes.get(agent.id);
    if (!missing || missing.operationId !== generation || now - missing.since < stalePaneGraceMs) return;
    const operation = current.activeOperation;
    if (operation?.status === "active") {
      const report = parseCompletionReport("Managed worker pane disappeared after the recovery grace period.", { outcome: "failed" });
      const failed = patchAgent(owner, current.id, {
        state: "failed", lastError: report.raw, activeOperation: terminalOperation(operation, "failed"),
        completionReport: report, completedAt: new Date().toISOString(),
      }, {
        operationId: operation.operationId,
        operationStatus: "active",
        interruptReservation: null,
        sendReservation: null,
        name: current.name,
        paneId: current.paneId,
      });
      missingPanes.delete(agent.id);
      if (!failed) return;
      commitTerminal(failed, "failed", report);
      await cleanupEphemeral(failed);
      return;
    }
    // Terminal entries whose pane is gone are no longer useful (including
    // persistent entries). Remove their registry row and startup artifacts
    // after the same grace, while retaining their durable result store entry.
    if (isTerminalMissing(current)) {
      const removed = removeAgent(owner, current.id, {
        operationId: operation?.operationId ?? null,
        operationStatus: operation?.status ?? null,
        ...(operation ? {} : { state: current.state }),
        interruptReservation: null,
        sendReservation: null,
        name: current.name,
        paneId: current.paneId,
      });
      if (removed) {
        if (current.ownerFile) safeUnlinkRegularFile(current.ownerFile);
        if (current.sessionFile) { try { fs.unlinkSync(current.sessionFile); } catch { /* already removed */ } }
        missingPanes.delete(agent.id);
      }
    }
  };

  pi.registerTool({
    name: "herd_list", label: "List Herdr agents", description: "List the managed worker roster and live state.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _onUpdate, ctx) {
      const live = await liveAgents(runner, signal);
      const byPane = new Map(live.map((entry) => [entry.pane_id, entry]));
      const now = Date.now();
      // The live listing is advisory and was obtained across an await. Apply
      // each observation with a generation CAS instead of rewriting the whole
      // registry from stale snapshots.
      const observedAgents = readRegistry(ctx.cwd);
      for (const agent of observedAgents) {
        const found = byPane.get(agent.paneId) ?? live.find((entry) => matchesLive(entry, agent.name));
        if (found) {
          missingPanes.delete(agent.id);
          patchAgent(ctx.cwd, agent.id, { state: reconcileAgentState(agent, found.agent_status) }, generationExpectation(agent, agent.activeOperation?.status));
        } else {
          const generation = agent.activeOperation?.operationId ?? (isTerminalMissing(agent) ? `terminal:${agent.state}` : undefined);
          if (generation) {
            const previous = missingPanes.get(agent.id);
            if (!previous || previous.operationId !== generation) missingPanes.set(agent.id, { operationId: generation, since: now });
          } else {
            missingPanes.delete(agent.id);
          }
          // Do not reconcile on the first missing observation. The grace starts
          // at `now`, captured only after liveAgents has returned.
          patchAgent(ctx.cwd, agent.id, { state: isTerminalMissing(agent) ? agent.state : "unknown" }, generationExpectation(agent, agent.activeOperation?.status));
        }
      }
      for (const agent of observedAgents) {
        const found = byPane.get(agent.paneId) ?? live.find((entry) => matchesLive(entry, agent.name));
        if (!found) await reconcileStaleAgent(agent, now);
      }
      const reconciled = readRegistry(ctx.cwd);
      const profiles = profileNames(ctx.cwd);
      const managedLines = reconciled.map((agent) =>
        `- ${agent.name}: ${agent.state}, ${agent.persistent ? "persistent" : "ephemeral"}, ${agent.paneId}${agent.activeOperation ? `, ${operationLabel(agent.activeOperation)}` : ""}`,
      );
      const liveLines = live.map((agent) =>
        `- ${agent.name ?? agent.agent ?? "unknown"}: ${normalizeLiveState(agent.agent_status)}, ${agent.pane_id ?? "no pane"}`,
      );
      const summary = [
        `Profiles: ${profiles.join(", ") || "none"}`,
        `Managed (${reconciled.length}):${managedLines.length ? `\n${managedLines.join("\n")}` : " none"}`,
        `Live (${live.length}):${liveLines.length ? `\n${liveLines.join("\n")}` : " none"}`,
      ].join("\n");
      return textResult(summary, { action: "list", agents: reconciled.map(notificationAgent), profiles, live });
    },
    renderCall(_args, theme) { return renderCall("list", undefined, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_resume", label: "Resume Herdr agent", description: "Resume a live persistent worker (including failed/interrupted) or blocked worker; optionally wait.",
    parameters: Type.Object({ target: AgentId, task: Type.String({ minLength: 1, maxLength: MAX_INPUT_CHARS }), wait: Type.Optional(Type.Boolean()), timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: DAY_MS })) }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const agent = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target);
      if (!agent) throw new Error(`Managed agent '${params.target}' not found; herd_resume only resumes workers owned by this session.`);
      if (agent.state === "starting") {
        throw new Error(`${params.target} is still starting; herd_resume is unavailable until initial task launch`);
      }
      // The live pane is normalized to idle after a blocked tool/report. Use
      // the persisted terminal generation and structured outcome rather than
      // the display state, which may have been refreshed from that idle pane.
      const blockedEphemeral = !agent.persistent
        && agent.activeOperation?.status === "blocked"
        && agent.completionReport?.outcome === "blocked";
      if (!agent.persistent && !blockedEphemeral) {
        throw new Error(`${params.target} is ephemeral and can only be resumed while blocked; spawn it with persistent: true to resume after other terminal outcomes.`);
      }
      const before = (await liveAgents(runner, signal)).find((entry) => matchesLive(entry, params.target));
      if (!before) throw new Error(`Herdr agent '${params.target}' is not live`);
      if (before.agent_status === "working") {
        throw new Error(`${params.target} is already working. Use herd_send to steer it or wait before resuming.`);
      }

      const operation = createOperation("resume", params.task, new Date().toISOString(), params.timeoutMs);
      // Persistent panes remain reusable after failed/interrupted turns. Keep
      // the state allow-list in the atomic claim so a stale live snapshot can
      // never replace a newer generation; ephemeral workers retain only the
      // blocked recovery path.
      const resumableStates: AgentState[] = agent.persistent
        ? ["idle", "blocked", "failed", "interrupted"]
        // Herdr reports a blocked pane as idle once its terminal report tool
        // returns. The operation/status CAS below still requires this exact
        // blocked generation, so accepting idle here cannot resume a newer
        // operation.
        : ["blocked", "idle"];
      const renderedAgent = claimOperation(ctx.cwd, agent.id, operation, {
        expectedOperationId: agent.activeOperation?.operationId,
        states: resumableStates,
      });
      if (!renderedAgent) throw new Error(`${params.target} changed generation while starting resume; retry after it settles`);
      const marker = operationMarker(operation.operationId);
      const wireTask = correlatedPrompt(params.task, operation.operationId);

      if (params.wait) waiters.set(operation.operationId, (waiters.get(operation.operationId) ?? 0) + 1);
      supervisePrompt(renderedAgent, wireTask, marker);
      if (params.wait) {
        try {
          onUpdate?.(textResult(`Waiting for ${params.target}…`, { action: "resume", agent: renderedAgent, operation }));
          const [result] = await waitForMany([operation.operationId], params.timeoutMs ?? 120_000, signal, ctx, onUpdate, true);
          const current = readRegistry(ctx.cwd).find((entry) => entry.id === agent.id);
          return textResult(`${compactResult(result)}\nSummary: ${clipUtf8(result.report.raw.split(/\r?\n/u).find((line) => line.trim())?.trim() || "(no report)", 240, "...")}`, { action: "resume", agent: current ? notificationAgent(current) : notificationAgent(renderedAgent), operation: compactOperationDetails(result.operation), operationIds: [result.operationId], report: compactReportDetails(result.report) });
        } finally {
          const count = (waiters.get(operation.operationId) ?? 1) - 1;
          if (count > 0) waiters.set(operation.operationId, count); else waiters.delete(operation.operationId);
        }
      }
      return textResult(`Follow-up sent to ${params.target} (operationId ${operation.operationId}).`, { action: "resume", agent: renderedAgent, operation });
    },
    renderCall(args, theme) { return renderCall("resume", args.target, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_interrupt", label: "Interrupt Herdr agent", description: "Interrupt the current worker turn while keeping its pane open.",
    parameters: Type.Object({ target: AgentId }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const owned = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target);
      if (!owned) throw new Error(`Managed agent '${params.target}' not found; herd_interrupt only interrupts workers owned by this session.`);
      const live = await liveAgents(runner, signal);
      const ownedLive = live.find((entry) => entry.pane_id === owned.paneId && (entry.name === owned.name || entry.agent === owned.name));
      if (!ownedLive) throw new Error(`Herdr agent '${params.target}' is not live or is not owned by this session`);
      const current = readRegistry(ctx.cwd).find((entry) => entry.id === owned.id);
      if (current?.state === "starting") {
        throw new Error(`${params.target} is still starting; herd_interrupt is unavailable until initial task launch`);
      }
      const operationId = current?.activeOperation?.operationId;
      if (!current || !operationId || current.activeOperation?.status !== "active") {
        throw new Error(`Managed agent '${params.target}' has no active operation to interrupt`);
      }
      // Reserve the exact generation while holding the registry lock. This
      // reservation survives the awaited ESC call and prevents a concurrent
      // settlement/new turn from making this interrupt target a replacement.
      const reserved = reserveInterrupt(ctx.cwd, current.id, operationId);
      if (!reserved) throw new Error(`Managed agent '${params.target}' no longer has an active operation`);
      cancelPendingMonitorRestarts(reserved.id);
      monitors.get(reserved.id)?.abort();
      try {
        await runner(["agent", "send-keys", reserved.name, "esc"], { signal, timeoutMs: 10_000 });
      } catch (error) {
        const recovered = releaseInterrupt(ctx.cwd, reserved.id, operationId);
        // The aborted monitor's finally runs in a later microtask. Defer the
        // restart so it cannot delete the freshly installed monitor.
        if (recovered) restartReleasedSendMonitor(recovered);
        throw error;
      }
      const report = parseCompletionReport("Interrupt requested by parent.", { outcome: "interrupted" });
      const interrupted = finalizeInterrupt(ctx.cwd, reserved.id, operationId, report);
      // Finalization is another CAS. Never report success when a settlement
      // or replacement won the generation race during send-keys.
      if (!interrupted) {
        const recovered = releaseInterrupt(ctx.cwd, reserved.id, operationId);
        if (recovered) restartReleasedSendMonitor(recovered);
        throw new Error(`Managed agent '${params.target}' changed generation before interrupt could settle`);
      }
      // Persist the interrupted result before tearing down an ephemeral pane;
      // persistent workers remain live and resumable.
      commitTerminal(interrupted, "interrupted", report);
      if (!interrupted.persistent) await cleanupEphemeral(interrupted);
      return textResult(`Interrupt requested for ${params.target}.`, { action: "interrupt", agent: interrupted, operation: interrupted.activeOperation, report, message: "Interrupt requested" });
    },
    renderCall(args, theme) { return renderCall("interrupt", args.target, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_close", label: "Close Herdr agent", description: "Close a worker, its pane, and unregister it.",
    parameters: Type.Object({ target: AgentId }),
    async execute(_id, params, _signal, onUpdate, ctx) {
      const agent = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target);
      if (!agent) throw new Error(`Managed agent '${params.target}' not found`);
      cancelPendingMonitorRestarts(agent.id);
      const reservation = `close:${randomUUID()}`;
      const closeReport = parseCompletionReport("Worker closed by parent during an active operation.", { outcome: "interrupted" });
      // Reserve the exact generation while holding the registry lock. The
      // reservation blocks claimOperation (send/resume/ask) before any await,
      // and the final removal below is CASed to this reservation.
      let closingAgent: ManagedAgent | undefined;
      let closeOutcome: CompletionOutcome | undefined;
      updateRegistry(ctx.cwd, (agents) => agents.map((entry) => {
        if (entry.id !== agent.id || entry.state === "closing"
          || entry.activeOperation?.operationId !== agent.activeOperation?.operationId
          || entry.interruptReservation || entry.sendReservation) return entry;
        const active = entry.activeOperation?.status === "active";
        const operation = active && entry.activeOperation
          ? terminalOperation(entry.activeOperation, "interrupted")
          : entry.activeOperation;
        closeOutcome = active ? "interrupted" : undefined;
        closingAgent = {
          ...entry,
          state: "closing",
          activeOperation: operation,
          completionReport: active ? closeReport : entry.completionReport,
          completedAt: active ? new Date().toISOString() : entry.completedAt,
          interruptReservation: reservation,
          updatedAt: new Date().toISOString(),
        };
        return closingAgent;
      }));
      if (!closingAgent) throw new Error(`Managed agent '${params.target}' changed generation while closing; retry after it settles`);
      monitors.get(agent.id)?.abort();
      if (closeOutcome) commitTerminal(closingAgent, closeOutcome, closeReport);
      onUpdate?.(textResult(`Closing ${agent.name}…`, { action: "close", agent: closingAgent }));
      await closeChild(runner, closingAgent.name, closingAgent.paneId);
      // Fork sessions are artifacts regardless of persistence: persistent
      // means the pane is reusable, not that its private session snapshot is.
      if (closingAgent.sessionFile) { try { fs.unlinkSync(closingAgent.sessionFile); } catch { /* already removed */ } }
      if (closingAgent.ownerFile) safeUnlinkRegularFile(closingAgent.ownerFile);
      removeAgent(ctx.cwd, closingAgent.id, {
        operationId: closingAgent.activeOperation?.operationId ?? null,
        interruptReservation: reservation,
        sendReservation: null,
        name: closingAgent.name,
        paneId: closingAgent.paneId,
      });
      return textResult(`Closed ${agent.name}.`, { action: "close", agent: { ...closingAgent, state: "done" } });
    },
    renderCall(args, theme) { return renderCall("close", args.target, theme); }, renderResult,
  });
  };
}

