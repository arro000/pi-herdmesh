import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { getMarkdownTheme, SessionManager, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { herdr, resultValue, type HerdrOptions } from "./herdr.js";
import { loadProfile, profileNames } from "./profiles.js";
import { readRegistry, updateRegistry } from "./registry.js";
import { correlatesOperation, createOperation, operationLabel, parseCompletionReport, terminalOperation, type AgentOperation, type CompletionOutcome, type CompletionReport } from "./lifecycle.js";
import { commitResult, findResult, readResults, transitionDelivery, type CompletionResult } from "./result-store.js";
import type { AgentState, ManagedAgent } from "./types.js";

const AgentId = Type.String({ minLength: 1, maxLength: 128, description: "Herdr agent name or pane id" });
const DAY_MS = 86_400_000;
const COMPLETION_LINES = 40;
const MAX_COMPLETION_MESSAGE_CHARS = 1_200;
const MAX_INPUT_CHARS = 32_000;
const DEFAULT_BATCH_CONCURRENCY = 4;
const ORCHESTRATOR_TOOLS = new Set(["herd_spawn", "herd_ask", "herd_wait", "herd_result", "herd_peek", "herd_list", "herd_resume", "herd_interrupt", "herd_close", "herd_manage"]);
const LAZY_HERD_TOOLS = new Set(["herd_ask", "herd_send", "herd_peek", "herd_list", "herd_resume", "herd_interrupt", "herd_close"]);
const NotifyPolicy = StringEnum(["always", "if-not-waited", "blockers-only", "never"] as const);

const SpawnSpec = Type.Object({
  task: Type.String({ minLength: 1, maxLength: MAX_INPUT_CHARS }),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  agent: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", description: "Exact project profile name; omit to use Pi defaults (there is no implicit 'default' profile)." })),
  persistent: Type.Optional(Type.Boolean({ description: "Keep the pane/session reusable after the turn settles; it becomes idle, not a blocking listener." })),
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

/** Compact model-visible completion handoff; the full report remains in details/result-store. */
export function formatCompletionMessage(agentName: string, status: CompletionOutcome, operation: AgentOperation | undefined, report: CompletionReport): string {
  const shortOp = operation?.operationId.slice(0, 8) ?? "none";
  const header = `[herdmesh] worker=${agentName} status=${status} kind=${operation?.kind ?? "unknown"} opId=${shortOp}`;
  const firstLine = report.raw.split(/\r?\n/u).find((line) => line.trim())?.trim() || "(no report)";
  const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 3)}...` : value;
  const items = (label: string, values: string[]) => values.slice(0, 3).map((value) => `${label}: ${clip(value, 160)}`).join("\n");
  let content = [header, `Summary: ${clip(firstLine, 240)}`, items("Files", report.files), items("Checks", report.checks), items("Risks", report.risks)].filter(Boolean).join("\n");
  if (content.length > MAX_COMPLETION_MESSAGE_CHARS) content = `${content.slice(0, MAX_COMPLETION_MESSAGE_CHARS - 3)}...`;
  return content;
}

function compactResult(result: CompletionResult): string {
  return `${result.agentName}: ${result.outcome} · ${result.operation.kind} ${result.operationId.slice(0, 8)} · files ${result.report.files.length} · checks ${result.report.checks.length} · risks ${result.report.risks.length}`;
}

async function listIntercomRoster(cwd: string, timeoutMs: number): Promise<Array<{ name?: string }>> {
  // Keep the vendored TypeScript module out of the package's narrow NodeNext
  // typecheck graph; Pi/jiti loads it directly at runtime.
  const modulePath = "./intercom/transient.ts";
  const transient = await import(modulePath) as { listTransient(options: { cwd: string; timeoutMs: number }): Promise<Array<{ name?: string }>> };
  return transient.listTransient({ cwd, timeoutMs });
}

async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      try { results[index] = { status: "fulfilled", value: await fn(items[index]!, index) }; }
      catch (reason) { results[index] = { status: "rejected", reason }; }
    }
  });
  await Promise.all(workers);
  return results;
}

interface ToolDetails {
  action: string;
  agent?: ManagedAgent;
  agents?: ManagedAgent[];
  profiles?: string[];
  operation?: AgentOperation;
  report?: CompletionReport;
  message?: string;
  live?: unknown;
}

export type HerdrRunner = (args: string[], options?: HerdrOptions) => Promise<unknown>;

export interface HerdmeshOptions {
  /** Herdr command runner; production defaults to the real CLI runner. */
  runner?: HerdrRunner;
  /** Injectable Intercom roster lookup for deterministic readiness tests. */
  listIntercom?: (cwd: string, timeoutMs: number) => Promise<Array<{ name?: string }>>;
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

const textResult = (value: unknown, details: ToolDetails = { action: "result" }) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  details,
});

const slug = (value: string, max = 32) =>
  value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max) || "task";

function normalizeState(value?: string): AgentState {
  return (["idle", "working", "blocked", "done", "unknown"] as const).includes(value as any)
    ? (value as AgentState)
    : "unknown";
}

const matchesLive = (entry: LiveAgent, target: string) =>
  entry.name === target || entry.agent === target || entry.pane_id === target;

const managedState = (value: string | undefined, persistent: boolean): AgentState => {
  const state = normalizeState(value);
  return persistent && state === "done" ? "idle" : state;
};

async function liveAgents(runner: HerdrRunner, signal?: AbortSignal): Promise<LiveAgent[]> {
  const value = resultValue<any>(await runner(["agent", "list"], { signal, timeoutMs: 15_000 }));
  return Array.isArray(value?.agents) ? value.agents : Array.isArray(value) ? value : [];
}

const workerOwnerFile = (cwd: string, paneId: string) => path.join(cwd, ".pi", "runtime", `herdmesh-owner-${paneId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
const operationMarker = (operationId: string) => `[HERDMESH_OPERATION:${operationId}]`;
const correlatedPrompt = (prompt: string, operationId: string) => `${prompt}\n\n${operationMarker(operationId)}`;

async function readAgent(runner: HerdrRunner, target: string, afterText?: string, lines = 20): Promise<string> {
  const value = resultValue(await runner([
    "agent", "read", target, "--source", "recent-unwrapped", "--lines", String(Math.min(100, Math.max(1, lines))),
  ], { timeoutMs: 15_000 }));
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
  return (pi: ExtensionAPI): void => {
  const monitors = new Map<string, AbortController>();
  const waiters = new Map<string, number>();
  const reservedNames = new Set<string>();
  let runtimeActive = false;

  const ownerCwd = (agent: Pick<ManagedAgent, "cwd" | "registryCwd">): string => agent.registryCwd ?? agent.cwd;

  const patchAgent = (cwd: string, id: string, patch: Partial<ManagedAgent>): ManagedAgent | undefined => {
    let updated: ManagedAgent | undefined;
    updateRegistry(cwd, (agents) => agents.map((entry) => {
      if (entry.id !== id) return entry;
      updated = { ...entry, ...patch, updatedAt: new Date().toISOString() };
      return updated;
    }));
    return updated;
  };

  const applyInlineState = async (cwd: string, agent: ManagedAgent | undefined, state: AgentState) => {
    if (!agent) return;
    if (!agent.persistent && (state === "idle" || state === "done")) {
      await closeChild(runner, agent.name, agent.paneId);
      updateRegistry(cwd, (agents) => agents.filter((entry) => entry.id !== agent.id));
      return;
    }
    patchAgent(cwd, agent.id, { state });
  };

  const cleanupEphemeral = async (agent: ManagedAgent) => {
    if (agent.persistent) return;
    await closeChild(runner, agent.name, agent.paneId);
    if (agent.sessionFile) { try { fs.unlinkSync(agent.sessionFile); } catch { /* already removed */ } }
    if (agent.ownerFile) { try { fs.unlinkSync(agent.ownerFile); } catch { /* already removed */ } }
    updateRegistry(ownerCwd(agent), (agents) => agents.filter((entry) => entry.id !== agent.id));
  };

  const operationMatches = (current: ManagedAgent | undefined, operation?: AgentOperation): boolean =>
    correlatesOperation(current?.id, current?.state, current?.activeOperation?.operationId, operation?.operationId);

  // Read the registry immediately before sendMessage. This guard only covers
  // the handoff to Pi; it cannot retract a message once sendMessage accepts it.
  const commitTerminal = (agent: ManagedAgent, outcome: CompletionOutcome, report: CompletionReport): CompletionResult | undefined => {
    const operation = agent.activeOperation;
    if (!operation || operation.status === "active") return undefined;
    const hasWaiter = [operation.operationId, agent.id, agent.name, agent.paneId].some((key) => waiters.has(key));
    const policy = agent.notify ?? "if-not-waited";
    const shouldNotify = policy === "always"
      || (policy === "if-not-waited" && !hasWaiter)
      || (policy === "blockers-only" && outcome !== "completed");
    const suppressed = !shouldNotify;
    const result = commitResult(ownerCwd(agent), { operationId: operation.operationId, agentId: agent.id, agentName: agent.name, paneId: agent.paneId, operation, outcome, report, parentPaneId: agent.parentPaneId, parentAgent: agent.parentAgent, persistent: agent.persistent, delivery: suppressed ? "wait-suppressed" : "pending" });
    if (shouldNotify && transitionDelivery(ownerCwd(agent), operation.operationId, "pending", "notified")) {
      if (!notifyParent(outcome, agent, report)) transitionDelivery(ownerCwd(agent), operation.operationId, "notified", "pending");
    }
    return result;
  };

  const notifyParent = (type: CompletionOutcome, agent: ManagedAgent, report: CompletionReport): boolean => {
    if (!runtimeActive) return false;
    const operation = agent.activeOperation;
    const current = readRegistry(ownerCwd(agent)).find((entry) => entry.id === agent.id);
    if (!operationMatches(current, operation)) return false;
    const content = formatCompletionMessage(agent.name, type, operation, report);
    try {
      pi.sendMessage({ customType: type === "completed" ? "herdmesh_complete" : `herdmesh_${type}`, content, display: true, details: { agent, operation, report } }, { deliverAs: "followUp", triggerTurn: true });
      return true;
    } catch { return false; }
  };

  const notifyStored = (cwd: string, result: CompletionResult): boolean => {
    if (!runtimeActive) return false;
    const agent = { id: result.agentId, name: result.agentName, role: result.agentName, paneId: result.paneId, cwd, parentPaneId: result.parentPaneId, parentAgent: result.parentAgent, persistent: result.persistent === true, state: result.outcome === "completed" ? "done" as const : result.outcome, createdAt: result.completedAt, activeOperation: result.operation };
    const content = formatCompletionMessage(result.agentName, result.outcome, result.operation, result.report);
    // Claim before sending so two reloaded runtimes cannot both emit the same
    // pending result. Restore pending if Pi rejects the handoff.
    if (!transitionDelivery(cwd, result.operationId, "pending", "notified")) return false;
    try {
      pi.sendMessage({ customType: result.outcome === "completed" ? "herdmesh_complete" : `herdmesh_${result.outcome}`, content, display: true, details: { agent, operation: result.operation, report: result.report } }, { deliverAs: "followUp", triggerTurn: true });
      return true;
    } catch {
      transitionDelivery(cwd, result.operationId, "notified", "pending");
      return false;
    }
  };

  const settle = async (item: ManagedAgent, controller: AbortController, reportMarker = item.task) => {
    if (controller.signal.aborted) return;
    let current = readRegistry(ownerCwd(item)).find((entry) => entry.id === item.id);
    if (!operationMatches(current, item.activeOperation)) return;
    if (item.activeOperation?.deadlineAt && Date.parse(item.activeOperation.deadlineAt) <= Date.now()) {
      const report = parseCompletionReport("Worker operation timeout", { outcome: "failed" });
      const failed = patchAgent(ownerCwd(item), item.id, { state: "failed", lastError: "timeout", activeOperation: terminalOperation(item.activeOperation, "failed"), completionReport: report });
      if (failed) { commitTerminal(failed, "failed", report); await cleanupEphemeral(failed); }
      return;
    }
    if (current?.activeOperation?.status && current.activeOperation.status !== "active") return;
    let state: AgentState = "idle";
    try {
      const list = await liveAgents(runner, controller.signal);
      const live = list.find((entry) => matchesLive(entry, item.name) || entry.pane_id === item.paneId);
      state = managedState(live?.agent_status, item.persistent);
    } catch {
      state = "unknown";
    }
    if (state === "working" || state === "starting") {
      const remaining = item.activeOperation?.deadlineAt ? Math.max(1_000, Date.parse(item.activeOperation.deadlineAt) - Date.now()) : DAY_MS;
      await runner(["agent", "wait", item.name, "--until", "idle", "--until", "done", "--until", "blocked", "--timeout", String(remaining)], { signal: controller.signal, timeoutMs: remaining + 5_000 });
      const list = await liveAgents(runner, controller.signal);
      state = managedState(list.find((entry) => matchesLive(entry, item.name) || entry.pane_id === item.paneId)?.agent_status, item.persistent);
    }
    // Re-check after blocking Herdr calls: a completion arriving after the
    // deadline must be classified as a timeout, never as completed.
    if (item.activeOperation?.deadlineAt && Date.parse(item.activeOperation.deadlineAt) <= Date.now()) {
      const report = parseCompletionReport("Worker operation timeout", { outcome: "failed" });
      const failed = patchAgent(ownerCwd(item), item.id, { state: "failed", lastError: "timeout", activeOperation: terminalOperation(item.activeOperation, "failed"), completionReport: report });
      if (failed) { commitTerminal(failed, "failed", report); await cleanupEphemeral(failed); }
      return;
    }
    const raw = await readAgent(runner, item.name, reportMarker, COMPLETION_LINES).catch(() => "");
    // A worker may reach a settled state before the deadline while collecting
    // its report crosses it. The deadline wins over a late completion.
    if (item.activeOperation?.deadlineAt && Date.parse(item.activeOperation.deadlineAt) <= Date.now()) {
      const report = parseCompletionReport("Worker operation timeout", { outcome: "failed" });
      const failed = patchAgent(ownerCwd(item), item.id, { state: "failed", lastError: "timeout", activeOperation: terminalOperation(item.activeOperation, "failed"), completionReport: report });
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
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const submittedEnvelope = current?.submittedReport;
    const submitted = submittedEnvelope && submittedEnvelope.operationId === item.activeOperation?.operationId
      ? submittedEnvelope.report
      : undefined;
    const outcome = submitted?.outcome ?? observedOutcome;
    const report = { ...(submitted ?? parseCompletionReport(raw, { outcome })), outcome };
    if (!operationMatches(current, item.activeOperation) || (current?.activeOperation && current.activeOperation.status !== "active")) return;
    const operation = item.activeOperation ? terminalOperation(item.activeOperation, outcome) : undefined;
    if (outcome === "blocked") {
      const blocked = patchAgent(ownerCwd(item), item.id, { state: "blocked", activeOperation: operation, completionReport: report });
      if (blocked) commitTerminal(blocked, "blocked", report);
      return;
    }
    const terminal = outcome === "completed" ? (item.persistent ? "idle" : "done") : outcome;
    const done = patchAgent(ownerCwd(item), item.id, { state: terminal, activeOperation: operation, completionReport: report, completedAt: new Date().toISOString() });
    if (!done) return;
    commitTerminal(done, outcome, report);
    if (!done.persistent && !controller.signal.aborted) await cleanupEphemeral(done);
  };

  const monitorExisting = (item: ManagedAgent) => {
    if (monitors.has(item.id) || ["idle", "done", "failed", "interrupted", "closing"].includes(item.state)) return;
    const controller = new AbortController();
    monitors.set(item.id, controller);
    void settle(item, controller).catch(async (error) => {
      if (controller.signal.aborted) return;
      const timedOut = !!item.activeOperation?.deadlineAt && Date.parse(item.activeOperation.deadlineAt) <= Date.now();
      const report = parseCompletionReport(timedOut ? "Worker operation timeout" : (error instanceof Error ? error.message : String(error)), { outcome: "failed" });
      const current = readRegistry(ownerCwd(item)).find((entry) => entry.id === item.id);
      if (!operationMatches(current, item.activeOperation)) return;
      const failed = patchAgent(ownerCwd(item), item.id, { state: "failed", lastError: report.raw, activeOperation: item.activeOperation ? terminalOperation(item.activeOperation, "failed") : undefined, completionReport: report });
      if (failed) { commitTerminal(failed, "failed", report); await cleanupEphemeral(failed); }
    }).finally(() => {
      if (monitors.get(item.id) === controller) monitors.delete(item.id);
    });
  };

  const supervisePrompt = (item: ManagedAgent, prompt: string, reportMarker = prompt) => {
    const previous = monitors.get(item.id);
    previous?.abort();
    const controller = new AbortController();
    monitors.set(item.id, controller);
    void (async () => {
      try {
        patchAgent(ownerCwd(item), item.id, { state: "working", lastError: undefined });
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
        const failed = patchAgent(ownerCwd(item), item.id, { state: "failed", lastError: report.raw, activeOperation: item.activeOperation ? terminalOperation(item.activeOperation, "failed") : undefined, completionReport: report });
        if (failed) { commitTerminal(failed, "failed", report); await cleanupEphemeral(failed); }
      } finally {
        if (monitors.get(item.id) === controller) monitors.delete(item.id);
      }
    })();
  };

  pi.on("session_start", async (_event, ctx) => {
    runtimeActive = true;
    const currentPane = process.env.HERDR_PANE_ID;
    let self = currentPane ? readRegistry(ctx.cwd).find((entry) => entry.paneId === currentPane) : undefined;
    if (currentPane && !self) {
      try {
        const pointer = JSON.parse(fs.readFileSync(workerOwnerFile(ctx.cwd, currentPane), "utf8")) as { registryCwd?: unknown };
        if (typeof pointer.registryCwd === "string") self = readRegistry(pointer.registryCwd).find((entry) => entry.paneId === currentPane);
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
    if (currentPane) for (const result of readResults(ctx.cwd)) {
      if (result.delivery === "pending" && result.parentPaneId === currentPane) notifyStored(ctx.cwd, result);
    }
    // Every worker loads project extensions too. Only the Pi process that owns
    // an agent may recover its monitor, otherwise children race the parent to
    // report and close the same pane. Legacy active entries receive a persisted
    // synthetic operation before monitoring so recovery is generation-safe.
    for (const item of readRegistry(ctx.cwd)) {
      if (!item.parentPaneId || item.parentPaneId !== currentPane) continue;
      let recovered = item;
      if (!item.activeOperation && ["starting", "working", "blocked", "unknown"].includes(item.state)) {
        const operation = createOperation("spawn", item.task ?? `Recovered ${item.name}`, item.updatedAt ?? item.createdAt);
        const agents = updateRegistry(ctx.cwd, (current) => current.map((entry) =>
          entry.id === item.id && !entry.activeOperation ? { ...entry, activeOperation: operation } : entry,
        ));
        recovered = agents.find((entry) => entry.id === item.id) ?? item;
      }
      monitorExisting(recovered);
    }
  });

  pi.on("session_shutdown", async () => {
    runtimeActive = false;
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

  const waitForMany = async (keys: string[], timeoutMs: number | undefined, signal: AbortSignal | undefined, ctx: any, onUpdate?: (value: any) => void, alreadyClaimed = false): Promise<CompletionResult[]> => {
    const unique = [...new Set(keys.filter(Boolean))];
    if (!unique.length) throw new Error("At least one operationId or target is required");
    if (!alreadyClaimed) unique.forEach((key) => waiters.set(key, (waiters.get(key) ?? 0) + 1));
    const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error("Wait aborted");
        const results = unique.map((key) => findResult(ctx.cwd, key)).filter(Boolean) as CompletionResult[];
        onUpdate?.(textResult(`Waiting: ${results.length}/${unique.length} agents complete`, { action: "wait", message: `${results.length}/${unique.length} complete` }));
        if (results.length === unique.length) return results;
        await new Promise<void>((resolve, reject) => { const timer = setTimeout(resolve, Number.isFinite(deadline) ? Math.min(250, Math.max(1, deadline - Date.now())) : 250); signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("Wait aborted")); }, { once: true }); });
      }
      throw new Error(`Wait timed out (${unique.length} operations)`);
    } finally {
      if (!alreadyClaimed) unique.forEach((key) => { const count = (waiters.get(key) ?? 1) - 1; if (count > 0) waiters.set(key, count); else waiters.delete(key); });
    }
  };

  pi.registerTool({
    name: "herd_manage", label: "Load Herdmesh controls", description: "Activate optional Herdmesh lifecycle and diagnostic tools only when needed.",
    parameters: Type.Object({ tools: Type.Optional(Type.Array(StringEnum([...LAZY_HERD_TOOLS] as [string, ...string[]]), { minItems: 1, maxItems: 7 })) }),
    async execute(_id, params) {
      const requested = params.tools ?? [...LAZY_HERD_TOOLS];
      const active = typeof (pi as any).getActiveTools === "function" ? (pi as any).getActiveTools() as string[] : [];
      if (typeof (pi as any).setActiveTools === "function") (pi as any).setActiveTools([...new Set([...active, ...requested])]);
      return textResult(`Activated Herdmesh tools: ${requested.join(", ")}`, { action: "manage" });
    },
    renderCall(_args, theme) { return renderCall("manage", undefined, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_report", label: "Submit structured worker report", description: "Submit the current managed worker operation's structured terminal report. Available to workers; terminal scraping is only a fallback.",
    parameters: Type.Object({
      outcome: StringEnum(["completed", "blocked", "failed", "interrupted"] as const),
      files: Type.Optional(Type.Array(Type.String({ maxLength: 4096 }), { maxItems: 128 })),
      checks: Type.Optional(Type.Array(Type.String({ maxLength: 4096 }), { maxItems: 128 })),
      risks: Type.Optional(Type.Array(Type.String({ maxLength: 4096 }), { maxItems: 128 })),
      summary: Type.Optional(Type.String({ maxLength: 8000 })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const paneId = process.env.HERDR_PANE_ID;
      if (!paneId) throw new Error("herd_report is only available inside a Herdr-managed worker pane");
      let cursor = path.resolve(ctx.cwd);
      let owner: string | undefined;
      let agent: ManagedAgent | undefined;
      try {
        const pointer = JSON.parse(fs.readFileSync(workerOwnerFile(ctx.cwd, paneId), "utf8")) as { registryCwd?: unknown };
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
      updateRegistry(owner, (agents) => agents.map((entry) => entry.id === agent!.id
        ? { ...entry, submittedReport: { operationId: agent!.activeOperation!.operationId, report }, updatedAt: new Date().toISOString() }
        : entry));
      return { ...textResult(`Structured report submitted for ${agent.name} (${agent.activeOperation.operationId.slice(0, 8)}).`, { action: "report", agent, operation: agent.activeOperation, report }), terminate: true };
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
      persistent: Type.Optional(Type.Boolean({ description: "Keep the pane/session reusable after settlement. The worker becomes idle; it does not remain blocked listening. Default: false." })),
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
      for (const name of peerNames) reservedNames.add(name);
      for (const job of prepared as any[]) {
        job.__deferPrompt = prepared.length > 1 || params.peerGroup === true;
        job.__peerGroup = groupId;
        job.__peerNames = peerNames;
      }

      const settled = await mapConcurrent(prepared, Math.floor(params.maxConcurrency ?? DEFAULT_BATCH_CONCURRENCY),
        (job) => spawnOne(toolCallId, job, signal, onUpdate, ctx));
      for (const job of prepared as any[]) reservedNames.delete(job.__resolvedName);
      const successes = settled.filter((entry): entry is PromiseFulfilledResult<any> => entry.status === "fulfilled").map((entry) => entry.value);
      const failures = settled.filter((entry): entry is PromiseRejectedResult => entry.status === "rejected");
      const rollback = async () => {
        await Promise.all(successes.map(async (result) => {
          const agent = result.details.agent as ManagedAgent;
          monitors.get(agent.id)?.abort();
          await closeChild(runner, agent.name, agent.paneId);
          if (agent.ownerFile) { try { fs.unlinkSync(agent.ownerFile); } catch {} }
          if (agent.sessionFile) { try { fs.unlinkSync(agent.sessionFile); } catch {} }
          updateRegistry(ctx.cwd, (agents) => agents.filter((entry) => entry.id !== agent.id));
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
          while (Date.now() < deadline) {
            if (signal?.aborted) throw new Error("Operation aborted during Intercom readiness");
            const roster = await listRoster(ctx.cwd, Math.min(5_000, Math.max(500, deadline - Date.now())));
            const present = new Set(roster.map((session) => session.name));
            missing = successes.map((result) => result.details.agent.name as string).filter((name) => !present.has(name));
            if (!missing.length) break;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          if (missing.length) throw new Error(`Intercom readiness timed out; missing: ${missing.join(", ")}`);
        } catch (error) {
          // No task has been delivered before the barrier, so keeping these
          // sessions would leave inert orphans regardless of failureMode.
          await rollback();
          throw error;
        }
      }

      const waitedIds: string[] = [];
      for (const result of successes) {
        const wantsWait = result._params.wait === true;
        const operationId = result.details.operation.operationId as string;
        if (wantsWait) {
          waiters.set(operationId, (waiters.get(operationId) ?? 0) + 1);
          waitedIds.push(operationId);
        }
        result._launch?.();
      }

      let waited: CompletionResult[] = [];
      if (waitedIds.length) {
        try { waited = await waitForMany(waitedIds, params.waitTimeoutMs ?? params.timeoutMs, signal, ctx, onUpdate, true); }
        finally {
          for (const id of waitedIds) {
            const count = (waiters.get(id) ?? 1) - 1;
            if (count > 0) waiters.set(id, count); else waiters.delete(id);
          }
        }
      }
      const agents = successes.map((result) => result.details.agent as ManagedAgent);
      const lines = [
        ...successes.map((result) => {
          const terminal = waited.find((entry) => entry.operationId === result.details.operation.operationId);
          return terminal ? compactResult(terminal) : `${result.details.agent.name}: started · ${result.details.operation.operationId.slice(0, 8)}`;
        }),
        ...failures.map((entry) => `startup failed: ${entry.reason instanceof Error ? entry.reason.message : String(entry.reason)}`),
      ];
      const operation = waited[0]?.operation ?? successes[0]?.details.operation;
      const report = waited.at(-1)?.report;
      return textResult(lines.join("\n"), successes.length === 1
        ? { action: "spawn", agent: agents[0], operation, report }
        : { action: "spawn", agents, operation, report });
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
      if (contextMode === "fork") {
        const parentSession = ctx.sessionManager.getSessionFile();
        const leafId = ctx.sessionManager.getLeafId();
        if (!parentSession || !leafId || !fs.existsSync(parentSession)) throw new Error("Cannot fork context: parent session is not persisted or has no stable leaf");
        const manager = ctx.sessionManager as any;
        if (typeof manager.createBranchedSession !== "function") throw new Error("Cannot fork context: session manager is not persistent");
        snapshotFile = manager.createBranchedSession(leafId);
        try { manager.setSessionFile?.(parentSession); } catch { /* parent restoration is best effort */ }
        if (!snapshotFile) throw new Error("Cannot fork context: unable to create branch snapshot");
        try {
          const fork = SessionManager.forkFrom(snapshotFile, cwd, undefined, { parentSession });
          forkFile = fork.getSessionFile();
        } finally { try { fs.unlinkSync(snapshotFile); } catch {} }
        if (!forkFile) throw new Error("Cannot fork context: fork session file was not created");
      }
      if (contextMode === "handoff" && !params.handoff && !(params.contextFiles?.length)) {
        throw new Error("context: handoff requires handoff text or contextFiles");
      }
      const operation = createOperation("spawn", params.task, new Date().toISOString(), params.timeoutMs);
      const taskSlug = slug(params.task, 22);
      const name = params.__resolvedName as string;
      const separateTab = params.separateTab !== false;
      const workspaceId = process.env.HERDR_WORKSPACE_ID;
      let tabId: string | undefined;
      let paneId: string | undefined;
      onUpdate?.(textResult(`Creating pane for ${name}…`, { action: "spawn" }));
      try {
        const created = separateTab
          ? resultValue<any>(await runner(["tab", "create", ...(workspaceId ? ["--workspace", workspaceId] : []), "--cwd", cwd, "--label", params.tabName ?? taskSlug, "--no-focus"], { signal, timeoutMs: 30_000 }))
          : resultValue<any>(await runner(["pane", "split", "--current", "--direction", "right", "--cwd", cwd, "--no-focus"], { signal, timeoutMs: 30_000 }));
        tabId = created?.tab?.tab_id ?? created?.tab_id;
        paneId = created?.root_pane?.pane_id ?? created?.pane?.pane_id ?? created?.pane_id;
        if (!paneId) throw new Error("Herdr did not return a new pane id");
        onUpdate?.(textResult(`Starting Pi worker ${name}…`, { action: "spawn" }));
        // Match the Pi/intercom presence name to the Herdr name so peers can
        // address this worker directly instead of depending on an unnamed alias.
        const workerArgs = forkFile
          ? ["--session", forkFile, ...profile.args, ...(params.args ?? []), "--name", name]
          : [...profile.args, ...(params.args ?? []), "--name", name];
        await runner(["agent", "start", name, "--kind", "pi", "--pane", paneId, "--timeout", "120000", "--", ...workerArgs], { signal, timeoutMs: 125_000 });
        if (params.spaceName && workspaceId) await runner(["workspace", "rename", workspaceId, params.spaceName], { signal, timeoutMs: 10_000 });
        if (tabId && params.tabName) await runner(["tab", "rename", tabId, params.tabName], { signal, timeoutMs: 10_000 });
      } catch (error) {
        if (paneId) await closeChild(runner, name, paneId);
        if (forkFile) { try { fs.unlinkSync(forkFile); } catch { /* already removed */ } }
        if (snapshotFile) { try { fs.unlinkSync(snapshotFile); } catch { /* already removed */ } }
        throw error;
      }
      const parentLive = (await liveAgents(runner, signal)).find((entry) => entry.pane_id === process.env.HERDR_PANE_ID);
      const parent = parentLive?.name ?? parentLive?.agent;
      const now = new Date().toISOString();
      const item: ManagedAgent = {
        id: randomUUID(), name, role: params.agent ?? name, paneId: paneId!, tabId, workspaceId,
        parentPaneId: process.env.HERDR_PANE_ID, parentAgent: parent, cwd, registryCwd: ctx.cwd, task: params.task,
        state: "starting", persistent: params.persistent === true, createdAt: now, updatedAt: now,
        activeOperation: operation, contextMode, sessionFile: forkFile, ownerFile: workerOwnerFile(cwd, paneId!),
        peerGroup: params.__peerGroup, peerNames: params.__peerNames,
        allowNestedHerd: params.allowNestedHerd === true, notify: params.notify ?? "if-not-waited",
      };
      updateRegistry(ctx.cwd, (agents) => [...agents.filter((entry) => entry.name !== name), item]);
      fs.mkdirSync(path.dirname(item.ownerFile!), { recursive: true, mode: 0o700 });
      fs.writeFileSync(item.ownerFile!, JSON.stringify({ registryCwd: ctx.cwd }), { mode: 0o600 });
      const parentTarget = process.env.HERDR_PANE_ID;
      const coordination = parentTarget ? `${parentTarget}${parent ? ` (${parent})` : ""}` : "none";
      const deadline = operation.deadlineAt ? `Deadline: ${operation.deadlineAt}\n` : "";
      const marker = operationMarker(operation.operationId);
      const peerContext = params.__peerGroup
        ? `Peer group: ${params.__peerGroup}\nPeers: ${(params.__peerNames as string[]).join(", ")}\nEvery listed peer has passed the Intercom readiness barrier.\n`
        : "";
      const handoffContext = contextMode === "handoff"
        ? `Curated handoff:\n${params.handoff?.trim() || "(no summary)"}\nRelevant file paths:\n${(params.contextFiles ?? []).map((file: string) => `- ${file}`).join("\n") || "- none"}\n`
        : "";
      const prompt = `${profile.prompt}Task: ${params.task}\n${handoffContext}${peerContext}Parent: ${coordination}\nOperation ID: ${operation.operationId}\n${deadline}Your Pi/intercom session name is ${name}. For direct peer coordination, use intercom send/ask with the peer's explicit name; do not route routine peer traffic through the parent. Use herd_send only to report a blocker to the parent. Finish by calling herd_report with structured outcome/files/checks/risks; terminal text parsing is fallback only.\n${marker}`;
      const result: any = textResult(`Started ${name} in ${paneId} · ${operation.operationId.slice(0, 8)}`, { action: "spawn", agent: item, operation });
      result._params = params;
      result._launch = () => supervisePrompt(item, prompt, marker);
      return result;
  }

  pi.registerTool({
    name: "herd_send", label: "Send to Herdr agent", description: "Steer an active worker without waiting or correlating a result.",
    parameters: Type.Object({ target: AgentId, message: Type.String({ minLength: 1, maxLength: MAX_INPUT_CHARS }), timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: DAY_MS })) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const agent = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target);
      const live = (await liveAgents(runner, signal)).find((entry) => matchesLive(entry, params.target));
      if (!live) throw new Error(`Herdr agent '${params.target}' is not live`);
      let operation: AgentOperation | undefined;
      let renderedAgent: ManagedAgent | undefined;
      if (agent) {
        // A send to an already-working worker is steering, not a new turn:
        // preserve its operation and monitor and never correlate a completion
        // with this non-blocking message.
        if (live.agent_status === "working") {
          await runner(["agent", "prompt", params.target, params.message], { signal, timeoutMs: 15_000 });
          renderedAgent = { ...agent };
        } else {
          operation = createOperation("send", params.message, new Date().toISOString(), params.timeoutMs);
          renderedAgent = patchAgent(ctx.cwd, agent.id, { state: "working", activeOperation: operation, submittedReport: undefined });
          const marker = operationMarker(operation.operationId);
          if (renderedAgent) supervisePrompt(renderedAgent, `${params.message}\n\n${marker}`, marker);
        }
      } else {
        await runner(["agent", "prompt", params.target, params.message], { signal, timeoutMs: 15_000 });
      }
      return textResult(`Message delivered to ${params.target}.`, { action: "send", agent: renderedAgent ?? (agent ? { ...agent, state: "working" } : undefined), operation, message: params.message });
    },
    renderCall(args, theme) { return renderCall("send", args.target, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_ask", label: "Ask Herdr agent", description: "Ask an idle worker a question and wait inline for its turn to settle.",
    parameters: Type.Object({ target: AgentId, message: Type.String({ minLength: 1, maxLength: MAX_INPUT_CHARS }), timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: DAY_MS })) }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const timeout = params.timeoutMs ?? 120_000;
      const before = (await liveAgents(runner, signal)).find((entry) => matchesLive(entry, params.target));
      if (before?.agent_status === "working") {
        throw new Error(`${params.target} is already working; herd_ask cannot safely associate a reply. Use herd_send or wait for it to settle.`);
      }
      onUpdate?.(textResult(`Waiting for ${params.target}…`, { action: "ask" }));
      const marker = operationMarker(randomUUID());
      const wireMessage = `${params.message}\n\n${marker}`;
      await runner(["agent", "prompt", params.target, wireMessage, "--wait", "--until", "idle", "--until", "done", "--until", "blocked", "--timeout", String(timeout)], { signal, timeoutMs: timeout + 5_000 });
      const raw = await readAgent(runner, params.target, marker, COMPLETION_LINES);
      const agent = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target);
      const currentLive = (await liveAgents(runner, signal)).find((entry) => matchesLive(entry, params.target));
      const state = managedState(currentLive?.agent_status, agent?.persistent ?? false);
      const report = parseCompletionReport(raw, { outcome: state === "blocked" ? "blocked" : "completed" });
      const renderedAgent = agent ? { ...agent, state } : undefined;
      await applyInlineState(ctx.cwd, agent, state);
      return textResult(raw, { action: "ask", agent: renderedAgent, report });
    },
    renderCall(args, theme) { return renderCall("ask", args.target, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_result", label: "Herdr result", description: "Read a stored terminal result without waiting or changing delivery.",
    parameters: Type.Object({ operationId: Type.Optional(Type.String()), target: Type.Optional(AgentId), full: Type.Optional(Type.Boolean({ description: "Return the full persisted record instead of a compact summary." })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!params.operationId && !params.target) throw new Error("operationId or target is required");
      const result = findResult(ctx.cwd, params.operationId ?? params.target);
      if (!result) throw new Error("No terminal result found");
      return textResult(params.full ? result : compactResult(result), { action: "result", operation: result.operation, report: result.report });
    },
    renderCall(args, theme) { return renderCall("result", args.operationId ?? args.target, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_peek", label: "Peek Herdr agent", description: "Inspect a worker and its live diagnostics read-only.",
    parameters: Type.Object({ target: AgentId, lines: Type.Optional(Type.Number({ minimum: 1, maximum: 100 })), includeTail: Type.Optional(Type.Boolean()), includeResult: Type.Optional(Type.Boolean()) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const requestedLines = params.lines ?? 20;
      const managed = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target || entry.id === params.target || entry.activeOperation?.operationId === params.target);
      const persisted = findResult(ctx.cwd, params.target);
      const live = (await liveAgents(runner, signal)).find((entry) => matchesLive(entry, params.target) || (managed && entry.pane_id === managed.paneId));
      const operation = managed?.activeOperation ?? (persisted?.operationId === params.target ? persisted.operation : undefined);
      const deadlineAt = operation?.deadlineAt;
      const remainingMs = deadlineAt ? Math.max(0, Date.parse(deadlineAt) - Date.now()) : undefined;
      let tail: string | undefined;
      // A closed ephemeral worker is intentionally served only from the result store.
      if (params.includeTail && live && (live.name ?? live.agent ?? live.pane_id)) {
        tail = await readAgent(runner, live.name ?? live.agent ?? live.pane_id!, undefined, requestedLines);
      }
      const state = managed ? (live ? managedState(live.agent_status, managed.persistent) : managed.state) : undefined;
      return textResult({
        target: params.target,
        managed: managed ? { name: managed.name, state, persistent: managed.persistent, paneId: managed.paneId } : undefined,
        live: live ? { name: live.name ?? live.agent, state: normalizeState(live.agent_status), paneId: live.pane_id } : undefined,
        operation: operation ? { operationId: operation.operationId, kind: operation.kind, status: operation.status } : undefined,
        deadlineAt,
        remainingMs,
        result: params.includeResult ? persisted : persisted ? compactResult(persisted) : undefined,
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
      const content = [`Completed ${results.length}/${new Set(keys).size}`, ...results.map(compactResult)].join("\n");
      return textResult(content, { action: "wait", operation: results[0]?.operation, report: results[results.length - 1]?.report });
    },
    renderCall(args, theme) { return renderCall("wait", args.operationId ?? args.target ?? (args.operationIds ? `${args.operationIds.length} operations` : `${args.targets?.length ?? 0} agents`), theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_list", label: "List Herdr agents", description: "List the managed worker roster and live state.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _onUpdate, ctx) {
      const live = await liveAgents(runner, signal);
      const byPane = new Map(live.map((entry) => [entry.pane_id, entry]));
      const agents = updateRegistry(ctx.cwd, (current) => current.map((agent) => {
        const found = byPane.get(agent.paneId);
        if (!found) return { ...agent, state: "unknown" as const };
        return { ...agent, state: managedState(found.agent_status, agent.persistent), updatedAt: new Date().toISOString() };
      }));
      const profiles = profileNames(ctx.cwd);
      const managedLines = agents.map((agent) =>
        `- ${agent.name}: ${agent.state}, ${agent.persistent ? "persistent" : "ephemeral"}, ${agent.paneId}${agent.activeOperation ? `, ${operationLabel(agent.activeOperation)}` : ""}`,
      );
      const liveLines = live.map((agent) =>
        `- ${agent.name ?? agent.agent ?? "unknown"}: ${normalizeState(agent.agent_status)}, ${agent.pane_id ?? "no pane"}`,
      );
      const summary = [
        `Profiles: ${profiles.join(", ") || "none"}`,
        `Managed (${agents.length}):${managedLines.length ? `\n${managedLines.join("\n")}` : " none"}`,
        `Live (${live.length}):${liveLines.length ? `\n${liveLines.join("\n")}` : " none"}`,
      ].join("\n");
      return textResult(summary, { action: "list", agents, profiles, live });
    },
    renderCall(_args, theme) { return renderCall("list", undefined, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_resume", label: "Resume Herdr agent", description: "Start a correlated follow-up operation on a managed persistent or blocked worker, optionally waiting inline.",
    parameters: Type.Object({ target: AgentId, task: Type.String({ minLength: 1, maxLength: MAX_INPUT_CHARS }), wait: Type.Optional(Type.Boolean()), timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: DAY_MS })) }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const agent = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target);
      if (!agent) throw new Error(`Managed agent '${params.target}' not found; herd_resume only resumes workers owned by this session.`);
      if (!agent.persistent && agent.state !== "blocked") {
        throw new Error(`${params.target} is ephemeral and cannot be resumed after settlement; spawn it with persistent: true.`);
      }
      const before = (await liveAgents(runner, signal)).find((entry) => matchesLive(entry, params.target));
      if (!before) throw new Error(`Herdr agent '${params.target}' is not live`);
      if (before.agent_status === "working") {
        throw new Error(`${params.target} is already working. Use herd_send to steer it or wait before resuming.`);
      }

      const operation = createOperation("resume", params.task, new Date().toISOString(), params.timeoutMs);
      const renderedAgent = patchAgent(ctx.cwd, agent.id, { state: "working", activeOperation: operation, submittedReport: undefined });
      if (!renderedAgent) throw new Error(`Managed agent '${params.target}' disappeared before resume`);
      const marker = operationMarker(operation.operationId);
      const wireTask = correlatedPrompt(params.task, operation.operationId);

      if (params.wait) waiters.set(operation.operationId, (waiters.get(operation.operationId) ?? 0) + 1);
      supervisePrompt(renderedAgent, wireTask, marker);
      if (params.wait) {
        try {
          onUpdate?.(textResult(`Waiting for ${params.target}…`, { action: "resume", agent: renderedAgent, operation }));
          const [result] = await waitForMany([operation.operationId], params.timeoutMs ?? 120_000, signal, ctx, onUpdate, true);
          const current = readRegistry(ctx.cwd).find((entry) => entry.id === agent.id);
          return textResult(result.report.raw, { action: "resume", agent: current ?? renderedAgent, operation: result.operation, report: result.report });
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
      const agent = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target);
      await runner(["agent", "send-keys", params.target, "esc"], { signal, timeoutMs: 10_000 });
      const report = parseCompletionReport("Interrupt requested by parent.", { outcome: "interrupted" });
      const current = agent && readRegistry(ctx.cwd).find((entry) => entry.id === agent.id);
      const interrupted = current && current.state !== "closing" ? patchAgent(ctx.cwd, current.id, {
        state: "interrupted",
        activeOperation: current.activeOperation ? terminalOperation(current.activeOperation, "interrupted") : undefined,
        completionReport: report,
        completedAt: new Date().toISOString(),
      }) : undefined;
      if (interrupted) {
        monitors.get(interrupted.id)?.abort();
        commitTerminal(interrupted, "interrupted", report);
      }
      return textResult(`Interrupt requested for ${params.target}.`, { action: "interrupt", agent: interrupted ?? agent, operation: interrupted?.activeOperation, report, message: "Interrupt requested" });
    },
    renderCall(args, theme) { return renderCall("interrupt", args.target, theme); }, renderResult,
  });

  pi.registerTool({
    name: "herd_close", label: "Close Herdr agent", description: "Close a worker, its pane, and unregister it.",
    parameters: Type.Object({ target: AgentId }),
    async execute(_id, params, _signal, onUpdate, ctx) {
      const agent = readRegistry(ctx.cwd).find((entry) => entry.name === params.target || entry.paneId === params.target);
      if (!agent) throw new Error(`Managed agent '${params.target}' not found`);
      patchAgent(ctx.cwd, agent.id, { state: "closing" });
      monitors.get(agent.id)?.abort();
      onUpdate?.(textResult(`Closing ${agent.name}…`, { action: "close", agent: { ...agent, state: "closing" } }));
      await closeChild(runner, agent.name, agent.paneId);
      if (!agent.persistent && agent.sessionFile) { try { fs.unlinkSync(agent.sessionFile); } catch { /* already removed */ } }
      if (agent.ownerFile) { try { fs.unlinkSync(agent.ownerFile); } catch { /* already removed */ } }
      updateRegistry(ctx.cwd, (agents) => agents.filter((entry) => entry.id !== agent.id));
      return textResult(`Closed ${agent.name}.`, { action: "close", agent: { ...agent, state: "done" } });
    },
    renderCall(args, theme) { return renderCall("close", args.target, theme); }, renderResult,
  });
  };
}

