import assert from "node:assert/strict";
import test from "node:test";
import { normalizeLiveState, reconcileAgentState } from "./herdmesh/agent-state.ts";

const base = (overrides = {}) => ({
  id: "a", name: "worker", role: "worker", paneId: "pane", cwd: ".",
  state: "working", persistent: false, createdAt: new Date(0).toISOString(),
  activeOperation: { operationId: "op-1", kind: "spawn", prompt: "task", startedAt: new Date(0).toISOString(), status: "active" },
  ...overrides,
});
const report = (outcome, operationId = "op-1") => ({ operationId, report: { outcome, files: [], checks: [], risks: [], raw: outcome } });

test("normalizes live and corrupted legacy display states", () => {
  assert.equal(normalizeLiveState("idle"), "idle");
  assert.equal(normalizeLiveState("working"), "working");
  for (const value of ["STARTING", "garbage", "failed", null, 42]) assert.equal(normalizeLiveState(value), "unknown");
  assert.equal(reconcileAgentState(base({ state: "corrupted" }), "idle"), "idle");
});

test("preserves matching structured blocked, failed, and interrupted outcomes", () => {
  for (const outcome of ["blocked", "failed", "interrupted"]) {
    assert.equal(reconcileAgentState(base({ submittedReport: report(outcome) }), "idle"), outcome);
  }
});

test("ignores stale submitted reports and preserves completed persistent idle behavior", () => {
  assert.equal(reconcileAgentState(base({ submittedReport: report("failed", "old-op") }), "idle"), "idle");
  assert.equal(reconcileAgentState(base({ persistent: true, activeOperation: { ...base().activeOperation, status: "completed" } }), "done"), "idle");
  assert.equal(reconcileAgentState(base({ persistent: false, activeOperation: { ...base().activeOperation, status: "completed" } }), "idle"), "done");
});
