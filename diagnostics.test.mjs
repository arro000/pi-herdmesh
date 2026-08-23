import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectDiagnostics, formatDiagnostics, MAX_DIAGNOSTICS_BYTES } from "./herdmesh/diagnostics.ts";
import { writeRegistry, registryPath } from "./herdmesh/registry.ts";
import { commitResult, resultStorePath } from "./herdmesh/result-store.ts";
import { createOperation, terminalOperation } from "./herdmesh/lifecycle.ts";

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "herdmesh-diagnostics-"));
const now = Date.now();
const active = createOperation("spawn", "SECRET PROMPT", new Date(now - 60_000).toISOString());
const terminal = terminalOperation(createOperation("send", "SECRET MESSAGE", new Date(now - 120_000).toISOString()), "completed");
writeRegistry(cwd, [
  { id: "secret-id", name: "secret-name", role: "worker", paneId: "secret-pane", cwd: "/Users/private", state: "working", persistent: true, createdAt: new Date(now - 300_000).toISOString(), activeOperation: active, interruptReservation: "secret-reservation" },
  { id: "ephemeral", name: "worker", role: "worker", paneId: "pane", cwd, state: "done", persistent: false, createdAt: new Date(now - 10_000).toISOString() },
]);
const result = commitResult(cwd, {
  operationId: terminal.operationId, agentId: "secret-id", agentName: "secret-name", paneId: "secret-pane",
  operation: terminal, outcome: "completed", report: { outcome: "completed", files: ["secret-file"], checks: [], risks: [], raw: "SECRET REPORT" },
  completedAt: new Date(now - 180_000).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString(), delivery: "pending",
});
const beforeRegistry = fs.statSync(registryPath(cwd)).mtimeMs;
const beforeResults = fs.statSync(resultStorePath(cwd)).mtimeMs;
const snapshot = collectDiagnostics({ cwd, now, monitorCount: 2, waiterCount: 3, intercom: { available: true, statuses: ["working", "idle", "working"] } });
assert.equal(snapshot.schemaVersion, 1);
assert.deepEqual(snapshot.registry.byState.working, 1);
assert.deepEqual(snapshot.registry.byPersistence, { persistent: 1, ephemeral: 1 });
assert.equal(snapshot.registry.activeOperations, 1);
assert.deepEqual(snapshot.registry.reservations, { total: 1, interrupt: 1, send: 0 });
assert.equal(snapshot.results.byOutcome.completed, 1);
assert.equal(snapshot.results.byDelivery.pending, 1);
assert.equal(snapshot.runtime.monitors, 2);
assert.equal(snapshot.runtime.waiters, 3);
assert.deepEqual(snapshot.intercom, { available: true, count: 3, byStatus: { working: 2, idle: 1 } });
assert.equal(fs.statSync(registryPath(cwd)).mtimeMs, beforeRegistry, "diagnostics must not write registry");
assert.equal(fs.statSync(resultStorePath(cwd)).mtimeMs, beforeResults, "diagnostics must not compact results");
const json = formatDiagnostics(snapshot, "json");
assert.ok(Buffer.byteLength(json) <= MAX_DIAGNOSTICS_BYTES);
for (const secret of ["SECRET PROMPT", "SECRET MESSAGE", "SECRET REPORT", "secret-name", "/Users/private", "secret-file"]) assert.ok(!json.includes(secret), `redacted output leaked ${secret}`);
const text = formatDiagnostics(snapshot, "text");
assert.ok(text.includes("registry count=2"));
assert.ok(text.includes("runtime monitors=2 waiters=3"));
assert.ok(!text.includes("secret-name"));
void result;
console.log("diagnostics tests passed");
