import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { IntercomClient } from "./client.ts";
import { EXTENSION_BUS_FEATURE } from "../types.ts";

test("validated session lifecycle messages reach broker-message subscribers", () => {
  const client = new IntercomClient();
  (client as any)._sessionId = "session-1";
  const received: unknown[] = [];
  client.onBrokerMessage((message) => received.push(message));
  const session = {
    id: "session-2",
    cwd: "/test",
    model: "test",
    pid: 2,
    startedAt: 1,
    lastActivity: 1,
  };

  (client as any).handleBrokerMessage({ type: "session_joined", session });
  (client as any).handleBrokerMessage({ type: "presence_update", session });
  (client as any).handleBrokerMessage({ type: "session_left", sessionId: "session-2" });

  assert.deepEqual(received, [
    { type: "session_joined", session },
    { type: "presence_update", session },
    { type: "session_left", sessionId: "session-2" },
  ]);
});

test("registered feature negotiation rejects non-string feature entries", () => {
  const client = new IntercomClient();
  assert.throws(
    () => (client as any).handleBrokerMessage({ type: "registered", sessionId: "session-1", features: ["valid", 123] }),
    /Invalid registered features/,
  );
});

test("malformed extension broker messages are rejected", () => {
  const client = new IntercomClient();
  (client as any)._sessionId = "session-1";

  assert.throws(
    () => (client as any).handleBrokerMessage({ type: "extension_owner", namespace: "test/v1", ownerId: "owner" }),
    /Invalid extension_owner/,
  );
  assert.throws(
    () => (client as any).handleBrokerMessage({ type: "extension_owner", namespace: "test/v1", ownerEpoch: "epoch" }),
    /Invalid extension_owner/,
  );
  assert.throws(
    () => (client as any).handleBrokerMessage({ type: "extension_message", namespace: "test/v1" }),
    /Invalid extension_message/,
  );
  assert.throws(
    () => (client as any).handleBrokerMessage({ type: "extension_state", namespace: "test/v1", revision: -1 }),
    /Invalid extension_state/,
  );
  assert.throws(
    () => (client as any).handleBrokerMessage({ type: "extension_state_result", namespace: "test/v1", committed: "yes", revision: 1 }),
    /Invalid extension_state_result/,
  );
  assert.doesNotThrow(() => (client as any).handleBrokerMessage({
    type: "extension_message",
    namespace: "test/v1",
    fromSessionId: "session-2",
    payload: { peerOnly: true },
  }));
});

test("connect rejects and cleans up when no broker is listening", async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-client-connect-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const client = new IntercomClient();
  try {
    await assert.rejects(
      client.connect({ cwd: "/tmp", model: "test", pid: 1, startedAt: 1, lastActivity: 1 }),
      /ENOENT|ECONNREFUSED|connect/i,
    );
    assert.equal((client as any).socket, null);
    assert.equal(client.sessionId, null);
    assert.equal(client.isConnected(), false);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("client operations fail fast when disconnected", async () => {
  const client = new IntercomClient();
  await assert.rejects(client.listSessions(), /Not connected/);
  await assert.rejects(client.send("worker", { text: "hello" }), /Not connected/);
  await assert.rejects(client.cancelMessage("message-1"), /Not connected/);
  assert.doesNotThrow(() => client.sendMessageReceipt({ messageId: "m", status: "queued", timestamp: 1 }));
  assert.doesNotThrow(() => client.cancelAsk("m"));
  assert.doesNotThrow(() => client.updatePresence({ status: "idle" }));
  assert.doesNotThrow(() => client.updateExtensionCapabilities([]));
  await client.disconnect();
});

test("client cleans pending requests when socket writes fail synchronously", async () => {
  const client = new IntercomClient();
  (client as any)._sessionId = "session-1";
  (client as any).socket = {
    destroyed: false,
    writableEnded: false,
    writable: true,
    write() { throw new Error("write failed"); },
  };

  await assert.rejects(client.listSessions(), /write failed/);
  assert.equal((client as any).pendingLists.size, 0);
  await assert.rejects(client.send("worker", { text: "hello", messageId: "send-1" }), /write failed/);
  assert.equal((client as any).pendingSends.size, 0);
  await assert.rejects(client.cancelMessage("send-1"), /write failed/);
  assert.equal((client as any).pendingSends.size, 0);
});

test("extension operations require negotiated broker support", () => {
  const client = new IntercomClient();
  (client as any)._sessionId = "session-1";
  const writes: Buffer[] = [];
  (client as any).socket = {
    destroyed: false,
    writableEnded: false,
    writable: true,
    write(chunk: Buffer) { writes.push(chunk); return true; },
  };
  assert.equal(client.supportsFeature(EXTENSION_BUS_FEATURE), false);
  assert.throws(
    () => client.sendExtensionMessage({ type: "extension_publish", namespace: "test/v1", audience: "capable", payload: {} }),
    /does not support/,
  );
  (client as any)._features = new Set([EXTENSION_BUS_FEATURE]);
  assert.doesNotThrow(() => client.sendExtensionMessage({ type: "extension_publish", namespace: "test/v1", audience: "capable", payload: {} }));
  assert.equal(writes.length, 1);
});

test("client validates broker message envelopes and optional state fields", () => {
  const client = new IntercomClient();
  (client as any)._sessionId = "session-1";
  const validSession = { id: "session-2", cwd: "/tmp", model: "test", pid: 2, startedAt: 1, lastActivity: 1 };
  const validMessage = { id: "message-1", timestamp: 1, content: { text: "hello" } };

  for (const message of [null, {}, { type: 1 }, { type: "unknown" },
    { type: "sessions", requestId: 1, sessions: [] },
    { type: "message", from: validSession, message: { ...validMessage, content: null } },
    { type: "delivered", messageId: 1 },
    { type: "delivered", messageId: "m", deliveryState: "bad" },
    { type: "delivered", messageId: "m", cancellationState: "bad" },
    { type: "delivery_failed", messageId: "m", reason: 1 },
    { type: "delivery_failed", messageId: "m", reason: "x", cancellationState: "bad" },
    { type: "message_receipt", from: validSession, receipt: { messageId: "m", status: "bad", timestamp: 1 } },
    { type: "message_control", from: validSession, control: { action: "bad", messageId: "m", timestamp: 1 } },
    { type: "session_joined", session: { ...validSession, pid: "2" } },
    { type: "session_left", sessionId: 1 },
    { type: "presence_update", session: { ...validSession, cwd: 1 } },
    { type: "error", error: 1 },
    { type: "extension_state", namespace: "x", revision: 1.5 },
    { type: "extension_state_result", namespace: "x", committed: true, revision: -1 },
  ]) {
    assert.throws(() => (client as any).handleBrokerMessage(message));
  }

  const errors: Error[] = [];
  client.on("error", (error) => errors.push(error));
  (client as any).handleBrokerMessage({ type: "error", error: "broker rejected" });
  assert.equal(errors[0]?.message, "broker rejected");
  const controls: unknown[] = [];
  client.on("message_control", (_from, control) => controls.push(control));
  (client as any).handleBrokerMessage({ type: "message_control", from: validSession, control: { action: "cancel", messageId: "m", timestamp: 1 } });
  assert.deepEqual(controls, [{ action: "cancel", messageId: "m", timestamp: 1 }]);
});

test("client rejects duplicate pending message IDs without replacing the original timer", async () => {
  const client = new IntercomClient();
  const writes: any[] = [];
  (client as any)._sessionId = "session-1";
  (client as any).socket = {
    destroyed: false,
    writableEnded: false,
    writable: true,
    write(chunk: Buffer) { writes.push(JSON.parse(chunk.subarray(4).toString("utf8"))); return true; },
  };
  const first = client.send("worker", { text: "first", messageId: "same-id" });
  await assert.rejects(client.send("worker", { text: "duplicate", messageId: "same-id" }), /already pending/);
  assert.equal((client as any).pendingSends.size, 1);
  (client as any).handleBrokerMessage({ type: "delivered", messageId: "same-id" });
  assert.equal((await first).id, "same-id");
  assert.equal(writes.length, 1);
});

test("client correlates list responses and ignores late responses", async () => {
  const client = new IntercomClient();
  const writes: any[] = [];
  (client as any)._sessionId = "session-1";
  (client as any).socket = {
    destroyed: false,
    writableEnded: false,
    writable: true,
    write(chunk: Buffer) {
      writes.push(JSON.parse(chunk.subarray(4).toString("utf8")));
      return true;
    },
  };
  const pending = client.listSessions();
  const requestId = writes[0].requestId;
  const sessions = [{ id: "s", cwd: "/tmp", model: "m", pid: 1, startedAt: 1, lastActivity: 1 }];
  (client as any).handleBrokerMessage({ type: "sessions", requestId: "late", sessions });
  assert.equal((client as any).pendingLists.size, 1);
  (client as any).handleBrokerMessage({ type: "sessions", requestId, sessions });
  assert.deepEqual(await pending, sessions);
  assert.equal((client as any).pendingLists.size, 0);
});

test("cancelAsk ignores synchronous socket write failures", () => {
  const client = new IntercomClient();
  (client as any)._sessionId = "session-1";
  (client as any).socket = {
    destroyed: false,
    writableEnded: false,
    writable: true,
    write() {
      throw new Error("write failed");
    },
  };

  assert.doesNotThrow(() => client.cancelAsk("ask-1"));
});
