import { randomUUID } from "node:crypto";

export type OperationKind = "spawn" | "send" | "resume";
export type CompletionOutcome = "completed" | "blocked" | "failed" | "interrupted";
export type OperationStatus = "active" | CompletionOutcome;

export interface AgentOperation {
  operationId: string;
  kind: OperationKind;
  prompt: string;
  /** Original task is retained alongside prompt for callers using the legacy terminology. */
  task: string;
  startedAt: string;
  /** Optional worker deadline, persisted for reload recovery. */
  timeoutMs?: number;
  deadlineAt?: string;
  status?: OperationStatus;
  completedAt?: string;
}

export interface CompletionReport {
  outcome: CompletionOutcome;
  files: string[];
  checks: string[];
  risks: string[];
  raw: string;
}

const OUTCOMES = new Set<CompletionOutcome>(["completed", "blocked", "failed", "interrupted"]);

export function createOperation(kind: OperationKind, prompt: string, startedAt = new Date().toISOString(), timeoutMs?: number): AgentOperation {
  const operation: AgentOperation = { operationId: randomUUID(), kind, prompt, task: prompt, startedAt, status: "active" };
  if (timeoutMs !== undefined) { operation.timeoutMs = timeoutMs; operation.deadlineAt = new Date(Date.parse(startedAt) + timeoutMs).toISOString(); }
  return operation;
}

function asLines(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof value === "string") return value.split(/\r?\n/u).map((s) => s.replace(/^\s*[-*•]\s*/u, "").trim()).filter(Boolean);
  return value == null ? [] : [String(value)];
}

function outcome(value: unknown): CompletionOutcome | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.toLowerCase().trim().replace(/[\s_-]+/gu, "");
  if (normalized === "complete" || normalized === "completed" || normalized === "success" || normalized === "done") return "completed";
  if (normalized === "blocked") return "blocked";
  if (normalized === "failed" || normalized === "failure" || normalized === "error") return "failed";
  if (normalized === "interrupted" || normalized === "interrupt") return "interrupted";
  return undefined;
}

function jsonCandidate(raw: string): Record<string, unknown> | undefined {
  const candidates = [raw.trim(), ...Array.from(raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu), (m) => m[1].trim())];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* Continue with text parsing. */ }
  }
  // Workers occasionally prepend a sentence to a JSON object.
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* Text fallback below. */ }
  }
  return undefined;
}

function sectionValues(raw: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  let current: string | undefined;
  for (const line of raw.split(/\r?\n/u)) {
    const match = line.match(/^\s*(?:#+\s*)?(outcome|files?|checks?|risks?)\s*:?\s*(.*)$/iu);
    if (match) {
      current = match[1].toLowerCase().replace(/s$/u, "");
      result[current] = match[2].trim() ? asLines(match[2]) : [];
    } else if (current && /^\s*(?:[-*•]|\d+[.)])\s+/u.test(line)) {
      result[current].push(line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/u, "").trim());
    }
  }
  return result;
}

/** Parse the compact worker contract, accepting JSON, labelled sections, or prose. */
export function parseCompletionReport(input: unknown, fallback: Partial<Pick<CompletionReport, "outcome" | "files" | "checks" | "risks">> = {}): CompletionReport {
  const rawInput = typeof input === "string" ? input : input == null ? "" : JSON.stringify(input, null, 2);
  const raw = rawInput;
  const json = jsonCandidate(rawInput);
  const sections = sectionValues(rawInput);
  const parsedOutcome = outcome(json?.outcome) ?? outcome(sections.outcome?.join(" "));
  const lower = rawInput.toLowerCase();
  const inferred = lower.includes("interrupted") ? "interrupted" : lower.includes("blocked") ? "blocked" : /\b(failed|failure|error)\b/u.test(lower) ? "failed" : "completed";
  return {
    outcome: parsedOutcome ?? fallback.outcome ?? inferred,
    files: json ? asLines(json.files ?? json.file) : sections.file ?? fallback.files ?? [],
    checks: json ? asLines(json.checks ?? json.check) : sections.check ?? fallback.checks ?? [],
    risks: json ? asLines(json.risks ?? json.risk) : sections.risk ?? fallback.risks ?? [],
    raw,
  };
}

export function terminalOperation(operation: AgentOperation, status: CompletionOutcome): AgentOperation {
  return { ...operation, status, completedAt: new Date().toISOString() };
}

export function isTerminalOutcome(value: unknown): value is CompletionOutcome {
  return typeof value === "string" && OUTCOMES.has(value as CompletionOutcome);
}

export function operationLabel(operation?: Pick<AgentOperation, "kind" | "operationId">): string {
  return operation ? `${operation.kind} ${operation.operationId.slice(0, 8)}` : "";
}

/** Correlation predicate used immediately before parent notification. */
export function correlatesOperation(currentId: string | undefined, currentState: string | undefined, currentOperationId: string | undefined, expectedId: string | undefined): boolean {
  return !!currentId && currentState !== "closing" && !!expectedId && currentOperationId === expectedId;
}
