import type { ManagedAgent, AgentState } from "./types.js";

/** Normalize Herdr's live status into the small state vocabulary persisted by herdmesh. */
export function normalizeLiveState(value?: unknown): AgentState {
  return (["idle", "working", "blocked", "done", "unknown"] as const).includes(value as "idle" | "working" | "blocked" | "done" | "unknown")
    ? value as AgentState
    : "unknown";
}

/**
 * Reconcile a persisted agent with a live Herdr status. Structured terminal
 * outcomes win only when they belong to the current operation; stale reports
 * are deliberately ignored. Terminal operation status is authoritative over
 * Herdr's idle/done display race.
 */
export function reconcileAgentState(agent: ManagedAgent, liveStatus?: unknown): AgentState {
  const operationStatus = agent.activeOperation?.status;
  if (operationStatus === "blocked" || operationStatus === "failed" || operationStatus === "interrupted") {
    return operationStatus;
  }

  const submitted = agent.submittedReport;
  if (submitted && submitted.operationId === agent.activeOperation?.operationId) {
    if (submitted.report.outcome === "blocked" || submitted.report.outcome === "failed" || submitted.report.outcome === "interrupted") {
      return submitted.report.outcome;
    }
    if (submitted.report.outcome === "completed") return agent.persistent ? "idle" : "done";
  }

  if (operationStatus === "completed") return agent.persistent ? "idle" : "done";
  const state = normalizeLiveState(liveStatus);
  return agent.persistent && state === "done" ? "idle" : state;
}

/** Compatibility-friendly aliases for callers using the former inline names. */
export const normalizeState = normalizeLiveState;
export const reconcileState = reconcileAgentState;
