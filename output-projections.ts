import { clipUtf8, compactPeerIdentity, modelToolResultBytes, serializeModelText, utf8Bytes } from "./output-bounds.js";
import type { AgentOperation, CompletionOutcome, CompletionReport } from "./lifecycle.js";
import type { CompletionResult } from "./result-store.js";
import type { ManagedAgent, PeerIdentity } from "./types.js";

export const MAX_COMPLETION_MESSAGE_BYTES = 1_200;
export const MAX_INLINE_RESULT_BYTES = 8_000;
export const MAX_MODEL_RESULT_BYTES = 16 * 1024;
export const MAX_RESULT_CONTENT_BYTES = 10 * 1024;

/**
 * Project report lists for model-visible output without silently dropping items.
 * The durable report remains complete; callers can use the field pagination
 * hint in the marker to retrieve omitted entries. Keeping the marker in the
 * array preserves the long-standing report.files/checks/risks shape.
 */
function projectReportItems(values: string[], field: "files" | "checks" | "risks", limit: number, itemBytes: number): string[] {
  const displayed = Math.min(values.length, limit);
  const items = values.slice(0, displayed).map((value) => clipUtf8(value, itemBytes, "..."));
  const omitted = values.length - displayed;
  if (omitted > 0) {
    items.push(`...[report.${field} displayed=${displayed} total=${values.length} omitted=${omitted}; use herd_result field=report.${field} with offset/limitBytes]`);
  }
  return items;
}

/** Bound report details copied into tool/session messages; durable storage remains complete. */
function compactReportDetails(report: CompletionReport): CompletionReport {
  return {
    outcome: report.outcome,
    files: projectReportItems(report.files, "files", 4, 128),
    checks: projectReportItems(report.checks, "checks", 4, 128),
    risks: projectReportItems(report.risks, "risks", 4, 128),
    raw: clipUtf8(report.raw, 1 * 1024, "...[report truncated; use herd_result field pagination]"),
  };
}

/** Keep persisted records useful without replaying duplicate task/report payloads into model context. */
function modelVisibleResult(result: CompletionResult): unknown {
  return {
    operationId: result.operationId,
    agentId: result.agentId,
    agentName: result.agentName,
    paneId: result.paneId,
    outcome: result.outcome,
    completedAt: result.completedAt,
    operation: { operationId: result.operation.operationId, kind: result.operation.kind, status: result.operation.status, startedAt: result.operation.startedAt, completedAt: result.operation.completedAt },
    report: {
      outcome: result.report.outcome,
      files: projectReportItems(result.report.files, "files", 4, 128),
      checks: projectReportItems(result.report.checks, "checks", 4, 128),
      risks: projectReportItems(result.report.risks, "risks", 4, 128),
      raw: clipUtf8(result.report.raw, 1_024, "...[report truncated; use herd_result field pagination]"),
    },
  };
}

/** Read a durable string field without exposing the complete record at once. */
function resultFieldValue(result: CompletionResult, field: string): string {
  switch (field) {
    case "report.raw": return result.report.raw;
    case "operation.prompt": return result.operation.prompt;
    case "report.files": return JSON.stringify(result.report.files);
    case "report.checks": return JSON.stringify(result.report.checks);
    case "report.risks": return JSON.stringify(result.report.risks);
    case "record": return JSON.stringify(result);
    default: throw new Error(`Unsupported result field '${field}'`);
  }
}

/** Slice by UTF-8 bytes while returning offsets that can be used for the next page. */
function resultFieldPage(value: string, offset: number, limit: number): { value: string; offset: number; nextOffset?: number; complete: boolean; totalBytes: number } {
  const totalBytes = utf8Bytes(value);
  let skipped = 0;
  let output = "";
  for (const character of value) {
    const size = utf8Bytes(character);
    if (skipped < offset) { skipped += size; continue; }
    if (utf8Bytes(output) + size > limit) break;
    output += character;
    skipped += size;
  }
  const nextOffset = skipped < totalBytes ? skipped : undefined;
  return { value: output, offset, nextOffset, complete: nextOffset === undefined, totalBytes };
}

/**
 * Serialize a model-visible JSON projection without ever cutting through its
 * syntax. Large projections become a valid envelope whose preview is a JSON
 * string; durable callers can use field pagination for the complete value.
 */
function serializeBoundedJson(value: unknown, maxBytes = MAX_MODEL_RESULT_BYTES): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value, null, 2) ?? "null";
  } catch {
    serialized = "[unserializable result]";
  }
  if (utf8Bytes(serialized) <= maxBytes) {
    return serialized;
  }

  const base = {
    truncated: true,
    totalBytes: utf8Bytes(serialized),
    hint: "Use herd_result with field pagination for complete durable data.",
    preview: "",
  };
  const encode = (preview: string): string => JSON.stringify({ ...base, preview }, null, 2);
  let best = encode("");
  if (utf8Bytes(best) > maxBytes) {
    // The production budget is much larger than this envelope, but retain a
    // valid fallback for callers that exercise the helper with tiny limits.
    return maxBytes >= 2 ? "{}" : "0";
  }

  const characters = [...serialized];
  let low = 0;
  let high = characters.length;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = encode(characters.slice(0, middle).join(""));
    if (utf8Bytes(candidate) <= maxBytes) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

/** Compact model-visible completion handoff; the full report remains in details/result-store. */
export function formatCompletionMessage(agentName: string, status: CompletionOutcome, operation: AgentOperation | undefined, report: CompletionReport): string {
  // Notifications are model-visible and may be the only follow-up hint a
  // caller receives. Always retain the complete UUID so it can be passed
  // directly to herd_wait/herd_result.
  const opId = operation?.operationId ?? "none";
  const header = `[herdmesh] worker=${agentName} status=${status} kind=${operation?.kind ?? "unknown"} opId=${opId}`;
  const firstLine = report.raw.split(/\r?\n/u).find((line) => line.trim())?.trim() || "(no report)";
  const clip = (value: string, max: number) => clipUtf8(value, max, "...");
  // The structured report is retained in notification details and the durable
  // result. Keep notification content to a summary and counts instead of
  // replaying the same file/check/risk values in both model-visible branches.
  const counts = `Report: files=${report.files.length} checks=${report.checks.length} risks=${report.risks.length}`;
  let content = [header, `Summary: ${clip(firstLine, 240)}`, counts].join("\n");
  content = clipUtf8(content, MAX_COMPLETION_MESSAGE_BYTES, "...");
  return content;
}

function compactResult(result: CompletionResult): string {
  const count = (field: "files" | "checks" | "risks") => {
    const total = result.report[field].length;
    const omitted = Math.max(0, total - 4);
    return omitted > 0
      ? `${field} ${total} (total=${total} displayed=4 omitted=${omitted}; use herd_result field=report.${field})`
      : `${field} ${total}`;
  };
  return `${result.agentName}: ${result.outcome} · ${result.operation.kind} ${result.operationId} · ${count("files")} · ${count("checks")} · ${count("risks")}`;
}

function inlineResult(value: string, fullHint = false): string {
  const suffix = fullHint
    ? "\n...[truncated; use herd_result with full:true for the persisted report]"
    : "\n...[truncated to protect the orchestrator context]";
  return clipUtf8(value, MAX_INLINE_RESULT_BYTES, suffix);
}

function batchCompletionMessage(results: CompletionResult[]): string {
  const header = `[herdmesh] ${results.length} worker completions`;
  let content = [header, ...results.map(compactResult)].join("\n");
  if (utf8Bytes(content) > MAX_COMPLETION_MESSAGE_BYTES) {
    const visible: string[] = [header];
    for (const result of results) {
      const line = compactResult(result);
      const remaining = results.length - (visible.length - 1);
      const candidate = [...visible, line, `...${remaining - 1} more`].join("\n");
      if (utf8Bytes(candidate) > MAX_COMPLETION_MESSAGE_BYTES) break;
      visible.push(line);
    }
    const omitted = results.length - (visible.length - 1);
    if (omitted > 0) visible.push(`...${omitted} more; use herd_result by operationId`);
    content = clipUtf8(visible.join("\n"), MAX_COMPLETION_MESSAGE_BYTES, "...");
  }
  return content;
}

/**
 * Batch spawn output has a strict model-visible size limit. Keep the complete
 * operation IDs in a compact indexed section first, then append only complete
 * summary lines that fit in the remaining space. In particular, never run the
 * whole output through clipUtf8: doing so can split the final UUID.
 */
function batchSpawnMessage(
  workers: Array<{ name: string; operationId: string; summary: string }>,
  failures: string[],
): string {
  const lines = [
    `[herdmesh] ${workers.length} workers`,
    "operationIds (index: uuid):",
    ...workers.map((worker, index) => `${index}: ${worker.operationId}`),
  ];
  let content = lines.join("\n");
  const append = (line: string): boolean => {
    const candidate = `${content}\n${line}`;
    if (utf8Bytes(candidate) > MAX_RESULT_CONTENT_BYTES) return false;
    content = candidate;
    return true;
  };
  // Summaries are deliberately whole lines. Keep the compact status/details
  // useful for ordinary-sized batches without allowing them to displace IDs.
  for (const worker of workers) if (!append(worker.summary)) break;
  for (const failure of failures) if (!append(failure)) break;
  return content;
}

/** Stable, indexed aggregate output used by herd_result array queries. */
function aggregateResultMessage(results: CompletionResult[]): string {
  return batchSpawnMessage(results.map((result) => ({
    name: result.agentName,
    operationId: result.operationId,
    summary: compactResult(result),
  })), []);
}

export interface ToolDetails {
  action: string;
  agent?: ManagedAgent;
  agents?: ManagedAgent[];
  profiles?: string[];
  operation?: AgentOperation;
  report?: CompletionReport;
  message?: string;
  live?: unknown;
  operationIds?: string[];
}

/** Tool details are persisted alongside model-visible results; never retain full
 * worker prompts, tasks, reports, or intercom messages in that branch. The
 * level argument is used only when the complete content+details envelope does
 * not fit the global model budget; ordinary responses retain their shape. */
function compactToolOperation(operation: AgentOperation | undefined, level = 0): AgentOperation | undefined {
  if (!operation) return undefined;
  if (level >= 2) return {
    operationId: operation.operationId, kind: operation.kind, prompt: "", startedAt: operation.startedAt,
    status: operation.status, completedAt: operation.completedAt,
  };
  return level === 1
    ? { operationId: operation.operationId, kind: operation.kind, prompt: "", startedAt: operation.startedAt, status: operation.status, completedAt: operation.completedAt, deadlineAt: operation.deadlineAt }
    : { operationId: operation.operationId, kind: operation.kind, prompt: clipUtf8(operation.prompt, 256, "…"), startedAt: operation.startedAt,
      timeoutMs: operation.timeoutMs, deadlineAt: operation.deadlineAt, status: operation.status, completedAt: operation.completedAt };
}
function compactToolReport(report: CompletionReport | undefined, level = 0): CompletionReport | undefined {
  if (!report) return undefined;
  const itemLimit = level >= 2 ? 0 : level === 1 ? 2 : 4;
  const itemBytes = level === 1 ? 64 : 128;
  return {
    outcome: report.outcome,
    files: projectReportItems(report.files, "files", itemLimit, itemBytes),
    checks: projectReportItems(report.checks, "checks", itemLimit, itemBytes),
    risks: projectReportItems(report.risks, "risks", itemLimit, itemBytes),
    raw: level >= 2 ? "" : level === 1 ? "" : clipUtf8(report.raw, 1024, "…[report truncated]"),
  };
}
function compactToolAgent(agent: ManagedAgent | undefined, level = 0): ManagedAgent | undefined {
  if (!agent) return undefined;
  if (level >= 2) return { id: agent.id, name: agent.name, paneId: agent.paneId, state: agent.state, persistent: agent.persistent,
    activeOperation: compactToolOperation(agent.activeOperation, level), role: agent.role } as ManagedAgent;
  if (level === 1) return { id: agent.id, name: agent.name, role: agent.role, paneId: agent.paneId,
    state: agent.state, persistent: agent.persistent, activeOperation: compactToolOperation(agent.activeOperation, level), notify: agent.notify } as ManagedAgent;
  return { id: agent.id, name: agent.name, role: agent.role, paneId: agent.paneId, tabId: agent.tabId,
    workspaceId: agent.workspaceId, parentPaneId: agent.parentPaneId, parentAgent: agent.parentAgent, cwd: agent.cwd,
    // Keep the task useful in expanded renderers without retaining unbounded
    // worker prompt text in model-visible tool details.
    task: agent.task === undefined ? undefined : clipUtf8(agent.task, 256, "…"),
    registryCwd: agent.registryCwd, state: agent.state, persistent: agent.persistent, peerGroup: agent.peerGroup,
    peerRoster: agent.peerRoster?.slice(0, 32).map((peer) => compactPeerIdentity(peer as unknown as Record<string, unknown>) as PeerIdentity),
    createdAt: agent.createdAt, updatedAt: agent.updatedAt, completedAt: agent.completedAt,
    activeOperation: compactToolOperation(agent.activeOperation), notify: agent.notify };
}
function compactToolDetails(details: ToolDetails, level = 0): ToolDetails {
  // Details are consumed by renderers as well as serialized into model
  // context. Cap roster-like fields centrally so every tool remains bounded,
  // including synthetic/very large Herdr responses. Explicitly construct the
  // allowlist: spreading caller data here would let unknown fields bypass the
  // model budget.
  const compactLive = (value: unknown): unknown => level >= 1 || !Array.isArray(value) ? undefined : value.slice(0, 32).map((entry) => {
    if (!entry || typeof entry !== "object") return undefined;
    const row = entry as Record<string, unknown>;
    return Object.fromEntries(Object.entries(row).filter(([key]) => ["agent", "name", "agent_status", "pane_id", "tab_id", "workspace_id", "state_change_seq"].includes(key)).map(([key, item]) => [key, typeof item === "string" ? clipUtf8(item, 256, "…") : item]));
  });
  const compactIds = details.operationIds?.slice(0, 128).filter((id): id is string => typeof id === "string").map((id) => clipUtf8(id, level >= 4 ? 16 : 128, "…"));
  const out: ToolDetails = { action: clipUtf8(details.action, 128, "…") };
  // Level 3 is the UUID-preserving summary envelope: optional roster/detail
  // fields are deliberately omitted so a 128-worker indexed summary remains
  // visible under the shared content+details budget. Level 4 additionally
  // bounds non-UUID legacy IDs so even hostile synthetic details fit.
  const agent = level < 3 ? compactToolAgent(details.agent, level) : undefined;
  const agents = level < 3 ? details.agents?.slice(0, level >= 1 ? 16 : 32).map((item) => compactToolAgent(item, level)).filter((item): item is ManagedAgent => item !== undefined) : undefined;
  if (agent) out.agent = agent;
  if (agents?.length) out.agents = agents;
  if (level < 3 && details.profiles) out.profiles = details.profiles.slice(0, level >= 1 ? 16 : 32).map((profile) => clipUtf8(profile, level >= 1 ? 64 : 128, "…"));
  if (level < 3 && details.operation) out.operation = compactToolOperation(details.operation, level);
  if (compactIds?.length) out.operationIds = compactIds;
  const report = compactToolReport(details.report, level);
  if (report && level < 3) out.report = report;
  if (level === 0 && details.message !== undefined) out.message = clipUtf8(details.message, 512, "…");
  const live = compactLive(details.live);
  if (live !== undefined) out.live = live;
  return out;
}

function fitToolDetails(contentText: string, details: ToolDetails): ToolDetails {
  // Drop optional details in priority order while preserving operation IDs and
  // status/name metadata. This keeps the content summary (and complete UUIDs
  // already present in batch content) intact whenever possible.
  for (const level of [0, 1, 2, 3, 4] as const) {
    const candidate = compactToolDetails(details, level);
    if (modelToolResultBytes(contentText, candidate) <= MAX_MODEL_RESULT_BYTES) return candidate;
  }
  return compactToolDetails(details, 4);
}

function fitNotificationBatchDetails(contentText: string, results: CompletionResult[]): Record<string, unknown> {
  const entries = results.map((result) => ({
    operationId: result.operationId,
    agentName: clipUtf8(result.agentName, 128, "…"),
    outcome: result.outcome,
  }));
  const full = { results: entries };
  if (modelToolResultBytes(contentText, full) <= MAX_MODEL_RESULT_BYTES) return full;

  // Keep complete operation IDs even if future metadata fields make the full
  // projection too large. Callers chunk notifications, and generated IDs are
  // fixed-size UUIDs, so this fallback remains within the shared budget.
  return { operationIds: entries.map((entry) => entry.operationId) };
}


const textResult = (value: unknown, details: ToolDetails = { action: "result" }) => {
  const contentText = serializeModelText(value, MAX_RESULT_CONTENT_BYTES, "\n...[truncated; use the relevant pagination/result command]");
  let visibleDetails = fitToolDetails(contentText, details);
  if (modelToolResultBytes(contentText, visibleDetails) > MAX_MODEL_RESULT_BYTES) {
    // Extremely large caller-provided strings can still leave no room for
    // details after the normal 10 KiB content cap. Prefer a short summary and
    // explicit complete operation IDs over an arbitrary JSON clipping point.
    const firstLine = contentText.split(/\r?\n/u).find((line) => line.trim())?.trim() || "(no summary)";
    const ids = visibleDetails.operationIds ?? details.operationIds ?? [];
    const summary = [firstLine, ids.length ? `operationIds: ${ids.join(", ")}` : ""].filter(Boolean).join("\n");
    const minimal = compactToolDetails(details, 4);
    let low = 0;
    let high = Math.min(MAX_RESULT_CONTENT_BYTES, utf8Bytes(summary));
    let bounded = clipUtf8(summary, high, "\n...[summary truncated]");
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = clipUtf8(summary, middle, "\n...[summary truncated]");
      if (modelToolResultBytes(candidate, minimal) <= MAX_MODEL_RESULT_BYTES) {
        bounded = candidate;
        low = middle + 1;
      } else high = middle - 1;
    }
    visibleDetails = minimal;
    return { content: [{ type: "text" as const, text: bounded }], details: visibleDetails };
  }
  return { content: [{ type: "text" as const, text: contentText }], details: visibleDetails };
};

export {
  projectReportItems, compactReportDetails, modelVisibleResult, resultFieldValue, resultFieldPage,
  serializeBoundedJson, compactResult, inlineResult, batchCompletionMessage, batchSpawnMessage,
  aggregateResultMessage, compactToolOperation, compactToolReport, compactToolAgent, compactToolDetails,
  fitToolDetails, fitNotificationBatchDetails, textResult,
};
