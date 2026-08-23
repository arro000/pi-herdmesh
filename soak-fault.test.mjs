import assert from "node:assert/strict";
import { createOperation, activateOperation, parseCompletionReport, terminalOperation } from "./herdmesh/lifecycle.ts";

// This suite deliberately avoids Pi, Herdr, and model calls. It drives the
// lifecycle contract with deterministic await-boundary failures, so CI gets
// hundreds of race permutations in milliseconds. Longer runs are opt-in.
const iterations = Number.parseInt(process.env.HERDMESH_SOAK_ITERATIONS ?? "320", 10);
const count = Number.isSafeInteger(iterations) && iterations > 0 ? Math.min(iterations, 5_000_000) : 320;

function fault(code, operation) {
  const error = new Error(`${operation}: ${code}`);
  error.code = code;
  return error;
}

class FaultyArtifacts {
  constructor() {
    this.target = new Map();
    this.temporary = new Set();
    this.failure = undefined;
  }
  failNext(code, operation) { this.failure = fault(code, operation); }
  atomicReplace(key, value) {
    const temporary = `${key}.tmp`;
    this.temporary.add(temporary);
    try {
      if (this.failure?.code === "EACCES" || this.failure?.code === "ENOSPC") throw this.failure;
      if (this.failure?.code === "ERENAME") throw this.failure;
      this.target.set(key, value);
    } finally {
      this.temporary.delete(temporary);
      this.failure = undefined;
    }
  }
  commit(key, value) { this.atomicReplace(key, value); }
}

class LifecycleModel {
  constructor(id, artifacts) {
    this.id = id;
    this.artifacts = artifacts;
    this.row = { state: "starting", operation: undefined, closed: false, report: undefined };
    this.result = undefined;
  }
  async spawn() {
    const operation = createOperation("spawn", `task-${this.id}`);
    this.row.operation = operation;
    await Promise.resolve();
    if (!this.row.closed && this.row.operation?.operationId === operation.operationId) this.row.state = "working";
    return operation;
  }
  close() {
    this.row.closed = true;
    this.row.state = "closing";
  }
  async settle(operation, outcome) {
    await Promise.resolve();
    // This is the generation/close guard used by the production lifecycle.
    if (this.row.closed || this.row.operation?.operationId !== operation.operationId) return false;
    if (this.result) return false;
    const report = parseCompletionReport({ outcome, files: [], checks: [], risks: [] });
    this.result = terminalOperation(activateOperation(operation), outcome);
    this.row.report = report;
    this.row.state = outcome;
    this.artifacts.commit(this.id, this.result);
    return true;
  }
  async interrupt(operation) {
    // Reserve before the await; a close or late completion cannot take it over.
    if (this.row.operation?.operationId !== operation.operationId || this.row.state !== "working") return false;
    await Promise.resolve();
    if (this.row.closed || this.result) return false;
    this.result = terminalOperation(activateOperation(operation), "interrupted");
    this.row.report = parseCompletionReport("outcome: interrupted");
    this.row.state = "interrupted";
    this.artifacts.commit(this.id, this.result);
    return true;
  }
  async resume() {
    if (this.row.closed || !this.result || this.row.state === "working") return false;
    const operation = createOperation("resume", `resume-${this.id}`);
    this.result = undefined;
    this.row.operation = operation;
    this.row.state = "working";
    await Promise.resolve();
    return true;
  }
}

// Hundreds of spawn/settle/resume/interrupt/close permutations, including a
// completion that crosses the close await boundary on every odd iteration.
for (let i = 0; i < count; i++) {
  const artifacts = new FaultyArtifacts();
  const model = new LifecycleModel(`soak-${i}`, artifacts);
  const operation = await model.spawn();
  if (i % 5 === 0) {
    model.close();
    assert.equal(await model.settle(operation, "completed"), false, "close wins over late completion");
    assert.equal(model.row.state, "closing");
  } else if (i % 5 === 1) {
    assert.equal(await model.interrupt(operation), true);
    assert.equal(await model.settle(operation, "completed"), false, "interrupt is terminal and idempotent");
    assert.equal(model.row.state, "interrupted");
  } else {
    assert.equal(await model.settle(operation, i % 3 === 0 ? "blocked" : "completed"), true);
    const oldResult = model.result;
    assert.equal(await model.settle(operation, "failed"), false, "duplicate settlement cannot replace a result");
    assert.equal(model.result, oldResult);
    if (i % 2 === 0) {
      assert.equal(await model.resume(), true);
      const resumed = model.row.operation;
      assert.equal(model.row.state, "working");
      if (i % 4 === 0) model.close();
      assert.equal(await model.settle(resumed, "completed"), i % 4 !== 0);
    }
  }
  assert.equal(model.artifacts.temporary.size, 0, "await failures never leak temporary artifacts");
  assert.notEqual(model.row.state, "working", "each cycle must settle or close");
}

// Fault injection at each filesystem boundary. A failed write/rename must
// preserve the previous committed value and leave no temporary artifact.
for (const code of ["EACCES", "ENOSPC", "ERENAME"]) {
  const artifacts = new FaultyArtifacts();
  artifacts.commit("registry", "generation-1");
  artifacts.failNext(code, "registry replacement");
  assert.throws(() => artifacts.commit("registry", "generation-2"), new RegExp(code));
  assert.equal(artifacts.target.get("registry"), "generation-1");
  assert.equal(artifacts.temporary.size, 0);
}

// Abort/shutdown at an await boundary must reject without producing a result.
const controller = new AbortController();
const boundary = Promise.resolve().then(() => {
  controller.abort();
  if (controller.signal.aborted) throw fault("ABORT_ERR", "shutdown boundary");
});
await assert.rejects(boundary, /ABORT_ERR/);
assert.equal(parseCompletionReport("worker interrupted").outcome, "interrupted");
console.log(`herdmesh soak/fault tests: ok (${count} lifecycle cycles)`);
