import test from "node:test";
import assert from "node:assert/strict";
import { IntercomClient } from "./client.ts";
import { createMessageReader } from "./framing.ts";
import { isMessage, isMessageReceipt, isSessionInfo, isSessionRegistration } from "./protocol.ts";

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
  const pending = client.send("worker-1", { text: "hello", messageId: "message-1" });
  (client as any).handleBrokerMessage({
    type: "delivery_failed",
    messageId: "message-1",
    reason: "Session not found",
  });
  assert.deepEqual(await pending, { id: "message-1", delivered: false, reason: "Session not found" });

  const received = new Promise<any>((resolve) => client.once("message_receipt", (_from, receipt) => resolve(receipt)));
  const receipt = { messageId: "message-1", status: "injected", timestamp: 6 };
  (client as any).handleBrokerMessage({ type: "message_receipt", from: session, receipt });
  assert.deepEqual(await received, receipt);

  client.sendMessageReceipt({ messageId: "incoming-1", status: "receiver_received", timestamp: 7 });
  assert.deepEqual(decodeWrite(writes, 1), {
    type: "message_receipt",
    receipt: { messageId: "incoming-1", status: "receiver_received", timestamp: 7 },
  });
});
