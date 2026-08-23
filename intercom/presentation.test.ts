import assert from "node:assert/strict";
import test from "node:test";
import {
  duplicateSessionNames,
  firstTextContent,
  formatInboundDeliveryMetadata,
  formatMessageTimestamp,
  formatSessionLabel,
  formatSessionListRow,
  previewText,
  sessionIdPrefixes,
} from "./presentation.ts";
import type { Message, SessionInfo } from "./types.ts";

function session(id: string, name?: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    ...(name === undefined ? {} : { name }),
    cwd: "/work/project",
    model: "test-model",
    pid: 1,
    startedAt: 1,
    lastActivity: 1,
    ...overrides,
  };
}

test("duplicateSessionNames is case-insensitive and ignores unnamed sessions", () => {
  const duplicates = duplicateSessionNames([
    session("one", "Worker"),
    session("two", "worker"),
    session("three"),
    session("four", "Other"),
  ]);
  assert.deepEqual([...duplicates], ["worker"]);
});

test("sessionIdPrefixes disambiguates shared IDs while retaining readable segments", () => {
  const sessions = [
    session("abcdefgh-1111"),
    session("abcdefgh-2222"),
    session("unique-id"),
  ];
  assert.deepEqual([...sessionIdPrefixes(sessions)], [
    ["abcdefgh-1111", "abcdefgh-1"],
    ["abcdefgh-2222", "abcdefgh-2"],
    ["unique-id", "unique-i"],
  ]);

  const close = sessionIdPrefixes([
    session("abcdefghi-one"),
    session("abcdefghj-two"),
  ]);
  assert.equal(close.get("abcdefghi-one"), "abcdefghi");
  assert.equal(close.get("abcdefghj-two"), "abcdefghj");
});

test("session labels include an ID fragment only for duplicate names", () => {
  const duplicates = new Set(["worker"]);
  assert.equal(formatSessionLabel(session("123456789", "Worker"), duplicates), "Worker (12345678)");
  assert.equal(formatSessionLabel(session("123456789", "Other"), duplicates), "Other");
  assert.equal(formatSessionLabel(session("123456789"), duplicates), "123456789");
});

test("session list rows bound metadata and include self, cwd, status, and context", () => {
  const row = formatSessionListRow(session("id", "😀".repeat(100), {
    cwd: "/same",
    model: "model",
    status: "busy",
    contextPct: 72,
    contextTokens: 144000,
    contextWindow: 200000,
  }), "/same", true, "prefix");
  assert.match(row, /^• /);
  assert.match(row, /\[self, busy\]/);
  assert.match(row, /72% ctx \(144k\/200k\)/);
  assert.ok(Buffer.byteLength(row, "utf8") < 1_000, "row metadata stays bounded");

  const sameCwd = formatSessionListRow(session("id", undefined), "/work/project", false, "prefix");
  assert.match(sameCwd, /Unnamed session/);
  assert.match(sameCwd, /\[same cwd\]/);
});

test("previewText normalizes whitespace, handles empty input, and respects UTF-8 limits", () => {
  assert.equal(previewText("  hello\n\tworld  "), "hello world");
  assert.equal(previewText("   "), undefined);
  assert.equal(previewText(42), undefined);
  const bounded = previewText("😀😀😀", 5);
  assert.equal(bounded, "😀");
  assert.ok(Buffer.byteLength(bounded!, "utf8") <= 5);
});

test("firstTextContent selects the first text item and strips markdown emphasis", () => {
  assert.equal(firstTextContent({ content: [
    { type: "image", text: "ignored" },
    { type: "text", text: "**hello** **world**" },
    { type: "text", text: "later" },
  ] }), "hello world");
  assert.equal(firstTextContent({ content: [{ type: "image" }] }), "");
  assert.equal(firstTextContent({}), "");
});

test("message timestamps reject non-finite values", () => {
  assert.equal(formatMessageTimestamp(0), "1970-01-01T00:00:00.000Z");
  assert.equal(formatMessageTimestamp(Number.NaN), undefined);
  assert.equal(formatMessageTimestamp(undefined), undefined);
});

test("inbound delivery metadata projects optional wire fields in stable order", () => {
  const message: Message = {
    id: "message-1",
    timestamp: 0,
    senderSequence: 3,
    supersedes: "old",
    retryOf: "retry",
    brokerDeliveredAt: 1_000,
    receiverReceivedAt: 2_000,
    injectedAt: 3_000,
    content: { text: "hello" },
  };
  assert.equal(
    formatInboundDeliveryMetadata(message),
    "id message-1 · seq 3 · supersedes old · retry of retry · sent 1970-01-01T00:00:00.000Z · broker delivered 1970-01-01T00:00:01.000Z · receiver received 1970-01-01T00:00:02.000Z · injected 1970-01-01T00:00:03.000Z",
  );
  assert.equal(formatInboundDeliveryMetadata({ id: "minimal", timestamp: Number.NaN, content: { text: "" } }), "id minimal");
});
