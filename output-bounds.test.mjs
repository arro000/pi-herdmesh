import assert from "node:assert/strict";
import test from "node:test";
import {
  clipUtf8,
  compactPeerIdentity,
  modelToolResultBytes,
  serializeModelText,
  utf8Bytes,
} from "./herdmesh/output-bounds.ts";
import {
  compactReportDetails,
  compactResult,
  formatCompletionMessage,
  modelVisibleResult,
  resultFieldPage,
  resultFieldValue,
  serializeBoundedJson,
  textResult,
} from "./herdmesh/output-projections.ts";

const operation = {
  operationId: "op-123",
  kind: "spawn",
  prompt: "implement the change",
  startedAt: "2025-01-01T00:00:00.000Z",
  status: "completed",
};
const report = {
  outcome: "completed",
  files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
  checks: ["npm test"],
  risks: [],
  raw: "Summary line\n" + "x".repeat(2_000),
};
const completion = {
  operationId: "op-123",
  agentId: "agent-1",
  agentName: "worker",
  paneId: "pane-1",
  operation,
  outcome: "completed",
  report,
  completedAt: "2025-01-01T00:01:00.000Z",
  expiresAt: "2025-01-08T00:01:00.000Z",
  delivery: "pending",
};

test("counts UTF-8 bytes rather than JavaScript UTF-16 code units", () => {
  assert.equal(utf8Bytes("ascii"), 5);
  assert.equal(utf8Bytes("é"), 2);
  assert.equal(utf8Bytes("漢"), 3);
  assert.equal(utf8Bytes("😀"), 4);
  assert.equal(utf8Bytes("é漢😀"), 9);
});

test("clips only at complete Unicode code points and stays within the byte bound", () => {
  assert.equal(clipUtf8("hello", 5), "hello");
  assert.equal(clipUtf8("hello", 0), "");
  assert.equal(clipUtf8("hello", -1), "");
  assert.equal(clipUtf8("😀😀", 5, "!"), "😀!");
  assert.equal(clipUtf8("é漢😀", 8, "…"), "é漢…");
  assert.equal(utf8Bytes(clipUtf8("é漢😀", 8, "…")), 8);
  // A marker that does not fit is itself clipped, never allowed to exceed maxBytes.
  assert.equal(clipUtf8("abcdef", 3, "😀"), "");
  assert.equal(clipUtf8("abcdef", 4, "😀"), "😀");
  assert.equal(clipUtf8("abcdef", 5, "😀"), "a😀");
  assert.equal(utf8Bytes(clipUtf8("abcdef", 5, "😀")), 5);
  assert.equal(clipUtf8("abcdef", 2, ""), "ab");
});

test("serializes values safely, including bigint and circular values", () => {
  assert.equal(serializeModelText("😀😀", 5, "!"), "😀!");
  assert.equal(serializeModelText({ value: "ok" }, 100), '{\n  "value": "ok"\n}');
  assert.equal(serializeModelText({ count: 12n }, 100), '{\n  "count": "12n"\n}');
  assert.equal(serializeModelText(undefined, 100), "null");

  const circular = {};
  circular.self = circular;
  assert.equal(serializeModelText(circular, 100), "[unserializable result]");
  assert.ok(utf8Bytes(serializeModelText(circular, 8)) <= 8);
  assert.equal(serializeModelText(circular, 0), "");
});

test("compacts peer identity to the allowlisted fields and byte-safe lengths", () => {
  const identity = {
    id: "😀".repeat(100),
    name: "worker",
    cwd: "é".repeat(200),
    status: "working",
    startedAt: 123,
    connectedAt: null,
    pid: 42,
    secret: "must not leak",
    ignoredNumber: 7,
  };
  const compact = compactPeerIdentity(identity);
  assert.deepEqual(Object.keys(compact), ["id", "name", "cwd", "status", "startedAt", "connectedAt", "pid"]);
  assert.equal(compact.name, "worker");
  assert.equal(compact.status, "working");
  assert.equal(compact.startedAt, 123);
  assert.equal(compact.connectedAt, null);
  assert.equal(compact.pid, 42);
  assert.ok(utf8Bytes(compact.id) <= 128);
  assert.ok(utf8Bytes(compact.cwd) <= 256);
  assert.equal(compact.id.endsWith("…"), true);
  assert.equal(compact.cwd.endsWith("…"), true);
});

test("accounts for the complete model tool envelope, including multibyte and circular details", () => {
  const details = { message: "é😀" };
  const expected = JSON.stringify({ content: [{ type: "text", text: "ok" }], details });
  assert.equal(modelToolResultBytes("ok", details), utf8Bytes(expected));

  const circular = {};
  circular.self = circular;
  const fallback = JSON.stringify({
    content: [{ type: "text", text: "ok" }],
    details: "[unserializable details]",
  });
  assert.equal(modelToolResultBytes("ok", circular), utf8Bytes(fallback));
});

test("projects reports and completion notifications without replaying unbounded output", () => {
  const projected = compactReportDetails(report);
  assert.equal(projected.files.at(-1).includes("omitted=1"), true);
  assert.ok(projected.raw.length < report.raw.length);
  const message = formatCompletionMessage("worker", "completed", operation, report);
  assert.equal(message.includes("opId=op-123"), true);
  assert.equal(message.includes("files=5"), true);
  assert.ok(utf8Bytes(message) <= 1_200);
});

test("serializes bounded result projections as valid JSON and pages UTF-8 fields", () => {
  const bounded = serializeBoundedJson({ value: "😀".repeat(20_000) }, 256);
  assert.ok(utf8Bytes(bounded) <= 256);
  assert.equal(JSON.parse(bounded).truncated, true);
  const field = resultFieldValue(completion, "report.raw");
  const first = resultFieldPage(field, 0, 11);
  assert.equal(first.value, "Summary lin");
  assert.equal(first.complete, false);
  const second = resultFieldPage(field, first.nextOffset, 20);
  assert.equal(second.offset, first.nextOffset);
  assert.equal(second.value.startsWith("e\n"), true);
  assert.equal(compactResult(completion).includes("op-123"), true);
  assert.deepEqual(modelVisibleResult(completion).report.files.at(-1), projectedMarker());
});

test("bounds complete text tool envelopes while retaining operation identifiers", () => {
  const result = textResult("😀".repeat(100_000), { action: "result", operationIds: ["op-123"] });
  assert.ok(modelToolResultBytes(result.content[0].text, result.details) <= 16 * 1024);
  assert.equal(result.details.operationIds.includes("op-123"), true);
});

function projectedMarker() {
  return "...[report.files displayed=4 total=5 omitted=1; use herd_result field=report.files with offset/limitBytes]";
}
