import test from "node:test";
import assert from "node:assert/strict";
import { IntercomClient } from "./client.ts";
import { createMessageReader } from "./framing.ts";
import { isMessage, isMessageControl, isMessageReceipt, isSessionInfo, isSessionId, isSessionRegistration } from "./protocol.ts";
import {
  INTERCOM_MAX_ATTACHMENTS,
  INTERCOM_MAX_ATTACHMENT_CONTENT_BYTES,
  INTERCOM_MAX_TEXT_BYTES,
  validateIntercomActionInput,
  validateIntercomInput,
} from "../input-limits.ts";

const session = {
  id: "worker-1",
  name: "worker",
  cwd: "/project",
  model: "test/model",
  pid: 42,
  startedAt: 1,
  lastActivity: 2,
};

function frame(payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

function fakeConnectedClient(): { client: IntercomClient; writes: Buffer[] } {
  const client = new IntercomClient();
  const writes: Buffer[] = [];
  (client as any)._sessionId = "sender-1";
  (client as any).socket = {
    destroyed: false,
    writableEnded: false,
    writable: true,
    write(chunk: Buffer) { writes.push(Buffer.from(chunk)); return true; },
  };
  return { client, writes };
}

function decodeWrite(writes: Buffer[], index = 0): any {
  const value = writes[index];
  assert.ok(value, `missing socket write ${index}`);
  const length = value.readUInt32BE(0);
  assert.equal(value.length, length + 4);
  return JSON.parse(value.subarray(4).toString("utf8"));
}

test("framing reports malformed JSON and handler failures without dispatching later bytes", () => {
  const errors: Error[] = [];
  const messages: unknown[] = [];
  const reader = createMessageReader(
    (message) => messages.push(message),
    (error) => errors.push(error),
    128,
  );

  reader(Buffer.concat([frame("{"), frame(JSON.stringify({ ignored: true }))]));
  assert.deepEqual(messages, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Failed to parse intercom message/);

  const handlerErrors: Error[] = [];
  const throwingReader = createMessageReader(
    () => { throw new Error("consumer rejected message"); },
    (error) => handlerErrors.push(error),
  );
  throwingReader(frame(JSON.stringify({ valid: true })));
  assert.equal(handlerErrors.length, 1);
  assert.match(handlerErrors[0].message, /Failed to handle intercom message: consumer rejected message/);
});

test("protocol validators accept the compatible shapes and reject malformed nested fields", () => {
  const registration = {
    name: "worker",
    cwd: "/project",
    model: "test/model",
    pid: 42,
    startedAt: 1,
    lastActivity: 2,
  };
  const message = {
    id: "ask-1",
    timestamp: 3,
    senderSequence: 1,
    expectsReply: true,
    content: { text: "status?", attachments: [{ type: "context", name: "task", content: "inspect" }] },
  };
  const receipt = { messageId: "ask-1", status: "receiver_received", timestamp: 4 };

  assert.equal(isSessionRegistration(registration), true);
  assert.equal(isSessionInfo(session), true);
  assert.equal(isMessage(message), true);
  assert.equal(isMessageReceipt(receipt), true);

  assert.equal(isSessionRegistration({ ...registration, pid: "42" }), false);
  assert.equal(isSessionInfo({ ...session, contextPct: "50" }), false);
  assert.equal(isMessage({ ...message, content: { text: "x", attachments: [{ type: "url", name: "x", content: "x" }] } }), false);
  assert.equal(isMessage({ ...message, expectsReply: "yes" }), false);
  assert.equal(isMessageReceipt({ ...receipt, status: "delivered" }), false);
});

test("protocol guards reject invalid scalar, optional, and nested fields", () => {
  const registration = {
    name: "worker",
    cwd: "/project",
    model: "test/model",
    pid: 42,
    startedAt: 1,
    lastActivity: 2,
  };
  const info = { id: "worker-1", ...registration };
  const message = {
    id: "message-1",
    timestamp: 1,
    content: { text: "hello" },
  };

  for (const [key, value] of Object.entries({
    name: 1, cwd: 1, model: 1, pid: "42", startedAt: "1", lastActivity: "2", extensions: {}, status: 1,
  })) {
    assert.equal(isSessionRegistration({ ...registration, [key]: value }), false, `registration ${key}`);
  }
  for (const [key, value] of Object.entries({
    id: 1, cwd: 1, model: 1, pid: "42", startedAt: "1", lastActivity: "2", name: 1,
    runtimeFallbackAlias: "yes", connectedAt: "now", status: 1, peerUid: "42",
    contextPct: "50", contextTokens: "10", contextWindow: "20", trustedLocal: "yes",
  })) {
    assert.equal(isSessionInfo({ ...info, [key]: value }), false, `session info ${key}`);
  }
  assert.equal(isSessionId(""), false);
  assert.equal(isSessionId("  \t"), false);
  assert.equal(isSessionId("session-1"), true);

  for (const [key, value] of Object.entries({
    id: 1, timestamp: "1", senderSequence: "1", brokerReceivedAt: "1", brokerDeliveredAt: "1",
    receiverReceivedAt: "1", injectedAt: "1", supersedes: 1, retryOf: 1, replyTo: 1, expectsReply: "yes",
  })) {
    assert.equal(isMessage({ ...message, [key]: value }), false, `message ${key}`);
  }
  assert.equal(isMessage({ ...message, content: null }), false);
  assert.equal(isMessage({ ...message, content: { text: 1 } }), false);
  assert.equal(isMessage({ ...message, content: { text: "ok", attachments: {} } }), false);
  assert.equal(isMessage({ ...message, content: { text: "ok", attachments: [{ type: "file", name: 1, content: "x" }] } }), false);
  assert.equal(isMessage({ ...message, content: { text: "ok", attachments: [{ type: "file", name: "x", content: 1 }] } }), false);
  assert.equal(isMessage({ ...message, content: { text: "ok", attachments: [{ type: "file", name: "x", content: "x", language: 1 }] } }), false);

  for (const value of [null, {}, { messageId: 1, status: "queued", timestamp: 1 },
    { messageId: "m", status: "invalid", timestamp: 1 }, { messageId: "m", status: "queued", timestamp: "1" },
    { messageId: "m", status: "queued", timestamp: 1, detail: 1 }]) {
    assert.equal(isMessageReceipt(value), false);
  }
  for (const value of [null, {}, { messageId: 1, timestamp: 1, action: "cancel" },
    { messageId: "m", timestamp: "1", action: "cancel" }, { messageId: "m", timestamp: 1, action: "other" },
    { messageId: "m", timestamp: 1, action: "cancel", supersededBy: 1 }, { messageId: "m", timestamp: 1, action: "cancel", detail: 1 }]) {
    assert.equal(isMessageControl(value), false);
  }
  assert.equal(isMessageControl({ messageId: "m", timestamp: 1, action: "supersede", supersededBy: "new" }), true);
});

test("Intercom input limits use UTF-8 bytes and aggregate attachment content", async () => {
  const exactText = "x".repeat(INTERCOM_MAX_TEXT_BYTES);
  assert.equal(validateIntercomInput({ text: exactText }), null);
  assert.match(validateIntercomInput({ text: `${exactText}x` })!, /message text exceeds the 32 KiB UTF-8 limit/);
  assert.match(validateIntercomInput({ text: "😀".repeat(INTERCOM_MAX_TEXT_BYTES / 2) })!, /message text exceeds/);
  const oversizedActionText = `${exactText}x`;
  assert.equal(
    validateIntercomActionInput("send", oversizedActionText),
    validateIntercomActionInput("ask", oversizedActionText),
    "send and ask must apply the same semantic limits",
  );

  const attachments = Array.from({ length: INTERCOM_MAX_ATTACHMENTS }, (_, index) => ({
    type: "context" as const,
    name: `part-${index}`,
    content: "x".repeat(INTERCOM_MAX_ATTACHMENT_CONTENT_BYTES / INTERCOM_MAX_ATTACHMENTS),
  }));
  assert.equal(validateIntercomInput({ text: "ok", attachments }), null);
  assert.match(
    validateIntercomInput({ text: "ok", attachments: [...attachments, { type: "context", name: "extra", content: "" }] })!,
    /too many attachments \(9; max 8\)/,
  );
  assert.match(
    validateIntercomInput({ text: "ok", attachments: [
      { type: "file", name: "a", content: "x".repeat(INTERCOM_MAX_ATTACHMENT_CONTENT_BYTES) },
      { type: "file", name: "b", content: "y" },
    ] })!,
    /attachment content exceeds the 64 KiB total UTF-8 limit/,
  );
  assert.match(validateIntercomInput({ text: "ok", attachments: [{ type: "file", name: "n".repeat(513), content: "" }] })!, /attachment name exceeds/);
  assert.match(validateIntercomInput({ text: "ok", attachments: [{ type: "snippet", name: "a", language: "l".repeat(129), content: "" }] })!, /attachment language exceeds/);

  const oversizedMessage = {
    id: "large-1",
    timestamp: 3,
    content: { text: `${exactText}x` },
  };
  assert.equal(isMessage(oversizedMessage), false);

  const { client, writes } = fakeConnectedClient();
  await assert.rejects(
    client.send("worker-1", { text: `${exactText}x` }),
    /Invalid Intercom input: message text exceeds the 32 KiB UTF-8 limit/,
  );
  assert.equal(writes.length, 0);
});

test("registration and presence lifecycle messages are validated and forwarded", () => {
  const client = new IntercomClient();
  const observed: unknown[] = [];
  client.onBrokerMessage((message) => observed.push(message));

  (client as any).handleBrokerMessage({ type: "registered", sessionId: "sender-1", features: [] });
  (client as any).handleBrokerMessage({ type: "session_joined", session });
  (client as any).handleBrokerMessage({ type: "presence_update", session: { ...session, status: "working" } });
  (client as any).handleBrokerMessage({ type: "session_left", sessionId: session.id });

  assert.deepEqual(observed.map((message: any) => message.type), [
    "registered", "session_joined", "presence_update", "session_left",
  ]);
  assert.throws(
    () => (client as any).handleBrokerMessage({ type: "presence_update", session: { ...session, pid: "42" } }),
    /Invalid presence_update message/,
  );
  assert.throws(
    () => (client as any).handleBrokerMessage({ type: "registered", sessionId: "again" }),
    /duplicate registered/,
  );
});

test("send acknowledgements correlate by message id and replies preserve replyTo", async () => {
  const { client, writes } = fakeConnectedClient();
  const pending = client.send("worker-1", {
    text: "status?",
    messageId: "ask-1",
    expectsReply: true,
  });

  const outbound = decodeWrite(writes);
  assert.equal(outbound.type, "send");
  assert.equal(outbound.to, "worker-1");
  assert.equal(outbound.message.id, "ask-1");
  assert.equal(outbound.message.expectsReply, true);

  // A late/unrelated acknowledgement must not settle this send.
  (client as any).handleBrokerMessage({ type: "delivered", messageId: "other" });
  assert.equal((client as any).pendingSends.has("ask-1"), true);
  (client as any).handleBrokerMessage({ type: "delivered", messageId: "ask-1" });
  assert.deepEqual(await pending, { id: "ask-1", delivered: true });

  const incoming = new Promise<any>((resolve) => client.once("message", (_from, message) => resolve(message)));
  const reply = {
    id: "reply-1",
    timestamp: 5,
    replyTo: "ask-1",
    content: { text: "done" },
  };
  (client as any).handleBrokerMessage({ type: "message", from: session, message: reply });
  assert.equal((await incoming).replyTo, "ask-1");
});

test("delivery failures and receiver receipts correlate to the original message", async () => {
  const { client, writes } = fakeConnectedClient();
  const queued = client.send("worker-1", { text: "queued", messageId: "queued-1" });
  (client as any).handleBrokerMessage({ type: "delivered", messageId: "queued-1", deliveryState: "queued" });
  assert.deepEqual(await queued, { id: "queued-1", delivered: true, deliveryState: "queued" });

  const cancelled = client.cancelMessage("queued-1");
  (client as any).handleBrokerMessage({ type: "delivered", messageId: "queued-1", cancellationState: "removed" });
  assert.deepEqual(await cancelled, { id: "queued-1", delivered: true, cancellationState: "removed" });

  const pending = client.send("worker-1", { text: "hello", messageId: "message-1" });
  (client as any).handleBrokerMessage({
    type: "delivery_failed",
    messageId: "message-1",
    reason: "Session not found",
    cancellationState: "unknown",
  });
  assert.deepEqual(await pending, { id: "message-1", delivered: false, reason: "Session not found", cancellationState: "unknown" });

  const received = new Promise<any>((resolve) => client.once("message_receipt", (_from, receipt) => resolve(receipt)));
  const receipt = { messageId: "message-1", status: "injected", timestamp: 6 };
  (client as any).handleBrokerMessage({ type: "message_receipt", from: session, receipt });
  assert.deepEqual(await received, receipt);

  client.sendMessageReceipt({ messageId: "incoming-1", status: "receiver_received", timestamp: 7 });
  assert.deepEqual(decodeWrite(writes, writes.length - 1), {
    type: "message_receipt",
    receipt: { messageId: "incoming-1", status: "receiver_received", timestamp: 7 },
  });
});
