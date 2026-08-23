import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { IntercomClient } from "./client.ts";
import { createMessageReader, writeMessage } from "./framing.ts";
import { getBrokerSocketPath } from "./paths.ts";
import type { SessionInfo, SessionRegistration } from "../types.ts";

// A model-free wire harness: no Pi, Herdr, or real broker process is needed.
// CI runs a short burst; HERDMESH_SOAK_ITERATIONS is intentionally separate
// from the root lifecycle knob so reconnect stress can be tuned independently.
const rawIterations = process.env.INTERCOM_SOAK_ITERATIONS ?? "160";
const iterations = Number.parseInt(rawIterations, 10);
const count = Number.isSafeInteger(iterations) && iterations > 0 ? Math.min(iterations, 5_000_000) : 160;
const timeoutMs = process.env.INTERCOM_SOAK_ITERATIONS === undefined ? 30_000 : 3_600_000;

const peer: SessionInfo = {
  id: "soak-peer",
  name: "soak-peer",
  cwd: "/soak",
  model: "test/model",
  pid: process.pid,
  startedAt: Date.now(),
  lastActivity: Date.now(),
};

function registration(): SessionRegistration {
  return {
    name: "soak-client",
    cwd: "/soak",
    model: "test/model",
    pid: process.pid,
    startedAt: Date.now(),
    lastActivity: Date.now(),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("model-free reconnect, receipt burst, and await-boundary soak", { concurrency: false, timeout: timeoutMs, skip: process.platform === "win32" }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-intercom-soak-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousInterval = process.env.PI_INTERCOM_LIVENESS_INTERVAL_MS;
  const previousTimeout = process.env.PI_INTERCOM_LIVENESS_TIMEOUT_MS;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // Keep the heartbeat out of this deterministic reconnect loop.
  process.env.PI_INTERCOM_LIVENESS_INTERVAL_MS = "60000";
  process.env.PI_INTERCOM_LIVENESS_TIMEOUT_MS = "1000";

  const socketPath = getBrokerSocketPath();
  mkdirSync(path.dirname(socketPath), { recursive: true });
  try { unlinkSync(socketPath); } catch { /* no stale test socket */ }

  let activeSocket: net.Socket | undefined;
  let dropNextSend = false;
  let receiptCount = 0;
  const receiptWaiters: Array<() => void> = [];
  const server = net.createServer((socket) => {
    activeSocket = socket;
    const reader = createMessageReader((message: any) => {
      if (message?.type === "register") {
        writeMessage(socket, { type: "registered", sessionId: message.sessionId ?? "soak-session", features: [] });
        // Receipt bursts are sent as one write to exercise framing and the
        // client's event path under backpressure.
        for (let index = 0; index < 16; index++) {
          writeMessage(socket, {
            type: "message_receipt",
            from: peer,
            receipt: { messageId: `receipt-${receiptCount++}`, status: "acknowledged", timestamp: Date.now() },
          });
        }
        for (const resolve of receiptWaiters.splice(0)) resolve();
      } else if (message?.type === "list") {
        writeMessage(socket, { type: "sessions", requestId: message.requestId, sessions: [peer] });
      } else if (message?.type === "send" && !dropNextSend) {
        writeMessage(socket, { type: "delivered", messageId: message.message?.id, deliveryState: "delivered" });
      }
    }, (error) => {
      // The client deliberately destroys sockets during reconnect tests.
      if (!socket.destroyed) socket.destroy(error);
    });
    socket.on("data", reader);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  const client = new IntercomClient();
  client.on("error", () => undefined);
  let seenReceipts = 0;
  client.on("message_receipt", () => { seenReceipts += 1; });
  try {
    for (let index = 0; index < count; index++) {
      const before = seenReceipts;
      await client.connect(registration(), `soak-session-${index}`);
      if (seenReceipts < before + 16) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("receipt burst timed out")), 1000);
          receiptWaiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      assert.equal(seenReceipts - before, 16, "every reconnect receives a complete receipt burst");

      if (index % 4 === 0) {
        // Fault at an await boundary: the broker accepts the frame but never
        // replies, then shutdown must reject the pending request promptly.
        dropNextSend = true;
        const pending = client.send("soak-peer", { messageId: `pending-${index}`, text: "shutdown me" });
        // Attach the rejection handler before shutdown synchronously fails
        // pending requests, otherwise Node reports a transient unhandled reject.
        const rejected = assert.rejects(pending, /Client disconnected/);
        await sleep(0);
        await client.disconnect();
        await rejected;
        dropNextSend = false;
      } else {
        assert.deepEqual(await client.send("soak-peer", { messageId: `send-${index}`, text: "x" }), {
          id: `send-${index}`, delivered: true, deliveryState: "delivered",
        });
        const disconnected = once(client, "disconnected");
        assert.ok(activeSocket, "registered socket should be tracked");
        activeSocket.destroy();
        await disconnected;
      }
      assert.equal(client.isConnected(), false, "close/reconnect boundary leaves no half-open client");
    }
  } finally {
    await client.disconnect().catch(() => undefined);
    server.close();
    await once(server, "close").catch(() => undefined);
    rmSync(agentDir, { recursive: true, force: true });
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousInterval === undefined) delete process.env.PI_INTERCOM_LIVENESS_INTERVAL_MS;
    else process.env.PI_INTERCOM_LIVENESS_INTERVAL_MS = previousInterval;
    if (previousTimeout === undefined) delete process.env.PI_INTERCOM_LIVENESS_TIMEOUT_MS;
    else process.env.PI_INTERCOM_LIVENESS_TIMEOUT_MS = previousTimeout;
  }
});
