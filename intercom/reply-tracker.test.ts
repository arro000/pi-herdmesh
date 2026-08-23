import assert from "node:assert/strict";
import test from "node:test";
import { MAX_PENDING_ASKS, MAX_PENDING_TURN_CONTEXTS, ReplyTracker, type IntercomContext } from "./reply-tracker.ts";

function context(id: string, receivedAt: number, expectsReply = true, senderId = `sender-${id}`): IntercomContext {
  return {
    from: { id: senderId, name: senderId, cwd: "/tmp", model: "test", pid: 1, startedAt: receivedAt, lastActivity: receivedAt },
    message: { id, timestamp: receivedAt, expectsReply, content: { text: id } },
    receivedAt,
  };
}

test("pending asks stay bounded with deterministic oldest eviction", () => {
  const tracker = new ReplyTracker(10_000);
  const now = 1_000;
  for (let index = 0; index < MAX_PENDING_ASKS + 7; index += 1) {
    const item = context(`ask-${index}`, now);
    tracker.recordIncomingMessage(item.from, item.message, item.receivedAt);
  }

  const pending = tracker.listPending(now);
  assert.equal(pending.length, MAX_PENDING_ASKS);
  assert.equal(pending[0]?.message.id, `ask-7`);
  assert.equal(pending.at(-1)?.message.id, `ask-${MAX_PENDING_ASKS + 6}`);
});

test("current ask context survives ask overflow and timeout pruning", () => {
  const tracker = new ReplyTracker(10);
  const current = context("current", 100);
  tracker.recordIncomingMessage(current.from, current.message, current.receivedAt);
  tracker.queueTurnContext(current);
  tracker.beginTurn(100);

  for (let index = 0; index < MAX_PENDING_ASKS + 1; index += 1) {
    const item = context(`new-${index}`, 101);
    tracker.recordIncomingMessage(item.from, item.message, item.receivedAt);
  }

  const resolved = tracker.resolveReplyTarget({ replyTo: "current" }, 111);
  assert.equal(resolved.message.id, "current");
  assert.equal(tracker.resolveReplyTarget({ to: "sender-current" }, 111).message.id, "current");
  assert.equal(tracker.listPending(111).some((item) => item.message.id === "current"), false);
  tracker.endTurn();
  assert.throws(() => tracker.resolveReplyTarget({ replyTo: "current" }, 111), /No pending ask/);
});

test("a normal current turn does not hide a pending ask", () => {
  const tracker = new ReplyTracker(10_000);
  const normal = context("normal", 100, false);
  const ask = context("ask", 101, true);
  tracker.queueTurnContext(normal);
  tracker.beginTurn(100);
  tracker.recordIncomingMessage(ask.from, ask.message, ask.receivedAt);
  tracker.queueTurnContext(ask);

  assert.equal(tracker.resolveReplyTarget({}, 101).message.id, "ask");
  assert.equal(tracker.resolveReplyTarget({ to: "sender-ask" }, 101).message.id, "ask");
  assert.equal(tracker.resolveReplyTarget({ replyTo: "ask" }, 101).message.id, "ask");
  assert.throws(() => tracker.resolveReplyTarget({ replyTo: "normal" }, 101), /No pending ask/);
  tracker.endTurn();
});

test("turn contexts stay bounded and retain newest FIFO window", () => {
  const tracker = new ReplyTracker(10_000);
  for (let index = 0; index < MAX_PENDING_TURN_CONTEXTS + 5; index += 1) {
    tracker.queueTurnContext(context(`turn-${index}`, 1_000, false));
  }

  tracker.beginTurn(1_000);
  assert.throws(() => tracker.resolveReplyTarget({}), /No active intercom context/);
  tracker.endTurn();
});

test("duplicate IDs keep the first sender/context across overflow", () => {
  const tracker = new ReplyTracker(10_000);
  const first = context("shared-id", 100, true, "sender-a");
  const collision = context("shared-id", 101, true, "sender-b");
  tracker.recordIncomingMessage(first.from, first.message, first.receivedAt);
  tracker.recordIncomingMessage(collision.from, collision.message, collision.receivedAt);
  tracker.queueTurnContext(first);
  tracker.queueTurnContext(collision);

  assert.deepEqual(tracker.listPending(101).map((item) => item.from.id), ["sender-a"]);
  tracker.beginTurn(101);
  assert.equal(tracker.resolveReplyTarget({ replyTo: "shared-id" }, 101).from.id, "sender-a");

  for (let index = 0; index < MAX_PENDING_ASKS + 1; index += 1) {
    const item = context(`overflow-${index}`, 102, true, `sender-${index}`);
    tracker.recordIncomingMessage(item.from, item.message, item.receivedAt);
  }
  // A duplicate cannot replace the retained first context after overflow.
  tracker.recordIncomingMessage(collision.from, collision.message, 103);
  const retained = tracker.listPending(103).find((item) => item.message.id === "shared-id");
  assert.equal(retained?.from.id, "sender-a");
  tracker.endTurn();
});

test("duplicate IDs from the same sender are ignored deterministically", () => {
  const tracker = new ReplyTracker(10_000);
  const first = context("duplicate", 100, true, "sender-a");
  const changed = { ...first, receivedAt: 101, message: { ...first.message, content: { text: "altered" } } };
  tracker.recordIncomingMessage(first.from, first.message, first.receivedAt);
  tracker.recordIncomingMessage(changed.from, changed.message, changed.receivedAt);
  tracker.queueTurnContext(first);
  tracker.queueTurnContext(changed);
  tracker.beginTurn(101);

  const resolved = tracker.resolveReplyTarget({ replyTo: "duplicate" }, 101);
  assert.equal(resolved.from.id, "sender-a");
  assert.equal(resolved.message.content.text, "duplicate");
});

test("message controls only dismiss tracked asks, not ordinary turn contexts", () => {
  const tracker = new ReplyTracker(10_000);
  const normal = context("ordinary", 100, false);
  tracker.queueTurnContext(normal);
  assert.equal(tracker.dismissPendingAsk("ordinary"), false);

  const ask = context("ask", 101, true);
  tracker.recordIncomingMessage(ask.from, ask.message, ask.receivedAt);
  tracker.queueTurnContext(ask);
  assert.equal(tracker.dismissPendingAsk("unknown"), false);
  assert.deepEqual(tracker.listPending(101).map((item) => item.message.id), ["ask"]);
  assert.equal(tracker.dismissPendingAsk("ask"), true);
  assert.deepEqual(tracker.listPending(101), []);
});

test("expired asks and queued contexts are pruned before insertion and listing", () => {
  const tracker = new ReplyTracker(10);
  const expiredAsk = context("expired-ask", 0);
  const expiredContext = context("expired-context", 0, false);
  tracker.recordIncomingMessage(expiredAsk.from, expiredAsk.message, expiredAsk.receivedAt);
  tracker.queueTurnContext(expiredContext);

  const fresh = context("fresh", 11);
  tracker.recordIncomingMessage(fresh.from, fresh.message, fresh.receivedAt);
  tracker.queueTurnContext(fresh);
  assert.deepEqual(tracker.listPending(11).map((item) => item.message.id), ["fresh"]);

  tracker.beginTurn(11);
  assert.equal(tracker.resolveReplyTarget({}).message.id, "fresh");
});
