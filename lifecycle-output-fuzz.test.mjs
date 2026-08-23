import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeLiveState, reconcileAgentState } from "./herdmesh/agent-state.ts";
import { parseCompletionReport } from "./herdmesh/lifecycle.ts";
import { clipUtf8, modelToolResultBytes, serializeModelText, utf8Bytes } from "./herdmesh/output-bounds.ts";
import { readRegistry, registryPath } from "./herdmesh/registry.ts";
import { readResults, resultStorePath } from "./herdmesh/result-store.ts";

// A tiny fixed-seed generator keeps these broad checks reproducible without a
// property-testing dependency. All generated strings contain complete code
// points (unpaired UTF-16 surrogates are deliberately not generated).
function rng(seed = 0x51f15eed) {
  let state = seed >>> 0;
  return {
    next() {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0);
    },
    int(max) { return max <= 0 ? 0 : this.next() % max; },
    bool() { return (this.next() & 1) === 1; },
  };
}
const alphabet = ["a", "Z", "0", " ", "\n", "é", "漢", "😀", "🧵", "{", "}", "\\", "\"", "•"];
function text(random, max = 96) {
  let value = "";
  for (let i = 0, count = random.int(max + 1); i < count; i += 1) value += alphabet[random.int(alphabet.length)];
  return value;
}
function jsonValue(random, depth = 0) {
  if (depth >= 3) return random.bool() ? text(random, 40) : random.int(1000);
  switch (random.int(6)) {
    case 0: return null;
    case 1: return random.bool();
    case 2: return random.int(100_000);
    case 3: return text(random, 120);
    case 4: return Array.from({ length: random.int(5) }, () => jsonValue(random, depth + 1));
    default: {
      const object = {};
      for (let i = 0; i < random.int(5); i += 1) object[text(random, 12) || "key"] = jsonValue(random, depth + 1);
      return object;
    }
  }
}
function assertBoundedReport(report) {
  assert.ok(["completed", "blocked", "failed", "interrupted"].includes(report.outcome));
  assert.ok(utf8Bytes(report.raw) <= 32 * 1024);
  for (const values of [report.files, report.checks, report.risks]) {
    assert.ok(Array.isArray(values));
    assert.ok(values.length <= 32);
    assert.ok(values.every((value) => typeof value === "string" && utf8Bytes(value) <= 512));
  }
}

// Five thousand varied JSON/prose reports exercise all parser fallbacks while
// asserting that persistence remains bounded and always has a terminal result.
test("deterministic lifecycle parser fuzz stays bounded", () => {
  const random = rng();
  for (let i = 0; i < 5_000; i += 1) {
    const value = random.bool() ? JSON.stringify(jsonValue(random)) : text(random, 1_000);
    const report = parseCompletionReport(value, { files: ["fallback"], checks: [], risks: [] });
    assertBoundedReport(report);
  }
  for (const value of [undefined, null, true, 0, [], { outcome: "DONE", files: ["x"] }]) {
    assert.doesNotThrow(() => assertBoundedReport(parseCompletionReport(value)));
  }
});

test("terminal lifecycle outcomes are monotonic across arbitrary live displays", () => {
  const random = rng(0x1234abcd);
  const statuses = ["idle", "working", "blocked", "done", "unknown", "garbage", null, 17];
  for (let i = 0; i < 5_000; i += 1) {
    const persistent = random.bool();
    const operationId = `operation-${i}`;
    const terminal = ["completed", "blocked", "failed", "interrupted"][random.int(4)];
    const agent = {
      id: `agent-${i}`, name: "fuzz", role: "worker", paneId: "pane", cwd: ".",
      state: "working", persistent, createdAt: new Date(0).toISOString(),
      activeOperation: { operationId, kind: "spawn", prompt: "x", startedAt: new Date(0).toISOString(), status: terminal },
    };
    const expected = terminal === "completed" ? (persistent ? "idle" : "done") : terminal;
    for (const live of statuses) assert.equal(reconcileAgentState(agent, live), expected);
    const display = statuses[random.int(statuses.length)];
    assert.equal(normalizeLiveState(display), ["idle", "working", "blocked", "done", "unknown"].includes(display) ? display : "unknown");
  }
});

test("deterministic UTF-8 output fuzz never splits code points or exceeds bounds", () => {
  const random = rng(0x9e3779b9);
  for (let i = 0; i < 5_000; i += 1) {
    const value = text(random, 500);
    const marker = text(random, 20);
    const max = random.int(2_000);
    const clipped = clipUtf8(value, max, marker);
    assert.ok(utf8Bytes(clipped) <= max);
    assert.equal(Buffer.from(clipped, "utf8").toString("utf8"), clipped);
    assert.equal(clipped.includes("\ufffd"), false);
    const serialized = serializeModelText({ value, index: i }, max);
    assert.ok(utf8Bytes(serialized) <= max);
    assert.equal(modelToolResultBytes(clipped, { index: i }), utf8Bytes(JSON.stringify({ content: [{ type: "text", text: clipped }], details: { index: i } })));
  }
});

// Durable readers must treat arbitrary persisted bytes as an empty snapshot,
// rather than crashing or returning partially trusted records.
test("registry and result readers fail safely on deterministic corruption", () => {
  const random = rng(0xa11ce);
  const registryCwd = fs.mkdtempSync(path.join(os.tmpdir(), "herd-registry-fuzz-"));
  const resultCwd = fs.mkdtempSync(path.join(os.tmpdir(), "herd-result-fuzz-"));
  fs.mkdirSync(path.dirname(registryPath(registryCwd)), { recursive: true });
  fs.mkdirSync(path.dirname(resultStorePath(resultCwd)), { recursive: true });
  for (let i = 0; i < 600; i += 1) {
    const corrupt = random.bool() ? text(random, 2_000) : JSON.stringify(jsonValue(random));
    fs.writeFileSync(registryPath(registryCwd), corrupt);
    assert.doesNotThrow(() => {
      const rows = readRegistry(registryCwd);
      assert.ok(Array.isArray(rows));
    });
    fs.writeFileSync(resultStorePath(resultCwd), corrupt);
    assert.doesNotThrow(() => {
      const rows = readResults(resultCwd);
      assert.ok(Array.isArray(rows));
    });
  }
});

console.log("lifecycle/output fuzz tests: ok");
