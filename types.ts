import type { AgentOperation, CompletionReport } from "./lifecycle.js";
export type { AgentOperation, CompletionReport } from "./lifecycle.js";

export type AgentState = "starting" | "idle" | "working" | "blocked" | "closing" | "done" | "failed" | "interrupted" | "unknown";

/** Identity captured from the Intercom readiness roster, not just a display name. */
export interface PeerIdentity {
  id?: string;
  name?: string;
  cwd?: string;
  startedAt?: number;
  connectedAt?: number;
  pid?: number;
  status?: string;
}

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
  peerRoster?: PeerIdentity[];
  allowNestedHerd?: boolean;
  notify?: "always" | "if-not-waited" | "blockers-only" | "never";
  /** Latest operation is retained for correlation and reload recovery. Legacy entries may omit it. */
  activeOperation?: AgentOperation;
  /** Structured report submitted by herd_report; terminal scraping remains the fallback. */
  submittedReport?: { operationId: string; report: CompletionReport };
  completionReport?: CompletionReport;
  /** CAS reservation held while an interrupt/close request is in flight. */
  interruptReservation?: string;
  /** CAS reservation held while a non-blocking prompt is being delivered. */
  sendReservation?: string;
}
