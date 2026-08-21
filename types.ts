import type { AgentOperation, CompletionReport } from "./lifecycle.js";
export type { AgentOperation, CompletionReport } from "./lifecycle.js";

export type AgentState = "starting" | "idle" | "working" | "blocked" | "closing" | "done" | "failed" | "interrupted" | "unknown";

export interface ManagedAgent {
  id: string;
  name: string;
  role: string;
  paneId: string;
  tabId?: string;
  workspaceId?: string;
  parentPaneId?: string;
  parentAgent?: string;
  cwd: string;
  /** Parent-owned registry location; legacy entries fall back to cwd. */
  registryCwd?: string;
  task?: string;
  state: AgentState;
  persistent: boolean;
  createdAt: string;
  updatedAt?: string;
  completedAt?: string;
  lastError?: string;
  sessionId?: string;
  contextMode?: "fresh" | "fork" | "handoff";
  sessionFile?: string;
  ownerFile?: string;
  peerGroup?: string;
  peerNames?: string[];
  allowNestedHerd?: boolean;
  notify?: "always" | "if-not-waited" | "blockers-only" | "never";
  /** Latest operation is retained for correlation and reload recovery. Legacy entries may omit it. */
  activeOperation?: AgentOperation;
  /** Structured report submitted by herd_report; terminal scraping remains the fallback. */
  submittedReport?: { operationId: string; report: CompletionReport };
  completionReport?: CompletionReport;
}
