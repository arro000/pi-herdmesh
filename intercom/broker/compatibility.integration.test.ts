import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import net from "node:net";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { IntercomClient } from "./client.ts";
import { writeMessage } from "./framing.ts";
import { getBrokerConnectTarget } from "./paths.ts";
import type { Message, MessageReceipt, SessionInfo, SessionRegistration } from "../types.ts";

const intercomDir = fileURLToPath(new URL("..", import.meta.url));
const tsxCli = path.join(path.dirname(createRequire(import.meta.url).resolve("tsx")), "cli.mjs");

function registration(name: string): SessionRegistration {
  return {
    name,
    cwd: "/project",
    model: "test/model",
    pid: process.pid,
    startedAt: Date.now(),
    lastActivity: Date.now(),
  };
}

async function startBroker(agentDir: string): Promise<ChildProcessWithoutNullStreams> {
  const child = spawn(process.execPath, [tsxCli, path.join(intercomDir, "broker", "broker.ts")], {
    cwd: intercomDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  await Promise.race([
    new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("Intercom broker started")) resolve();
      });
      child.once("exit", (code, signal) => reject(new Error(`broker exited during startup (${code ?? signal})`)));
    }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("broker startup timed out")), 10_000)),
  ]);
  return child;
}

function nextEvent<T>(client: IntercomClient, event: string, timeoutMs = 3_000): Promise<T> {
  return Promise.race([
    once(client, event).then((args) => args[args.length - 1] as T),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), timeoutMs)),
  ]);
}

async function closeHealthProbe(agentDir: string): Promise<void> {
  const target = getBrokerConnectTarget(process.platform, { ...process.env, PI_CODING_AGENT_DIR: agentDir });
  const socket = typeof target === "string"
    ? net.connect(target)
    : net.connect({ host: target.host, port: target.port });
  await once(socket, "connect");
  writeMessage(socket, {
    type: "health",
    requestId: "shutdown-probe",
    ...(typeof target === "string" ? {} : { stateId: target.stateId }),
  });
  await once(socket, "data");
  socket.destroy();
  await once(socket, "close");
}

async function assertNoEvent(client: IntercomClient, event: string, timeoutMs = 150): Promise<void> {
  let observed = false;
  const onEvent = () => { observed = true; };
  client.on(event, onEvent);
  await new Promise((resolve) => setTimeout(resolve, timeoutMs));
  client.off(event, onEvent);
  assert.equal(observed, false, `unexpected ${event}`);
}

test("health-only probes arm idle shutdown, while registration cancels it", { timeout: 30_000 }, async () => {
  const firstAgentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-intercom-health-idle-"));
  const firstBroker = await startBroker(firstAgentDir);
  try {
    await closeHealthProbe(firstAgentDir);
    await once(firstBroker, "exit");
    assert.equal(firstBroker.exitCode, 0);
  } finally {
    if (firstBroker.exitCode === null) firstBroker.kill("SIGTERM");
    rmSync(firstAgentDir, { recursive: true, force: true });
  }

  const secondAgentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-intercom-health-register-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = secondAgentDir;
  const secondBroker = await startBroker(secondAgentDir);
  const client = new IntercomClient();
  client.on("error", () => {});
  try {
    await closeHealthProbe(secondAgentDir);
    await client.connect(registration("health-register"), "health-register-id");
    await new Promise((resolve) => setTimeout(resolve, 5_500));
    assert.equal(secondBroker.exitCode, null, "a registered session prevents probe idle shutdown");
  } finally {
    await client.disconnect().catch(() => undefined);
    if (secondBroker.exitCode === null) {
      secondBroker.kill("SIGTERM");
      await once(secondBroker, "exit").catch(() => undefined);
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(secondAgentDir, { recursive: true, force: true });
  }
});

test("broker supports presence, send/receipt, ask/reply correlation, and reconnect mailbox", { timeout: 30_000 }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-intercom-compat-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const broker = await startBroker(agentDir);
  const alice = new IntercomClient();
  let bob = new IntercomClient();
  const clients = [alice, bob];
  for (const client of clients) client.on("error", () => {});

  try {
    await alice.connect(registration("alice"), "alice-id");
    await bob.connect(registration("bob"), "bob-id");

    const presence = nextEvent<SessionInfo>(alice, "presence_update");
    bob.updatePresence({ status: "working", model: "test/updated" });
    assert.deepEqual(
      (({ id, status, model }) => ({ id, status, model }))(await presence),
      { id: "bob-id", status: "working", model: "test/updated" },
    );

    let respondToAsks = true;
    bob.on("message", (from: SessionInfo, message: Message) => {
      bob.sendMessageReceipt({ messageId: message.id, status: "receiver_received", timestamp: Date.now() });
      if (message.expectsReply && respondToAsks) {
        void bob.send(from.id, { text: "done", replyTo: message.id, messageId: "reply-1" }).catch(() => undefined);
      }
    });
    const receipt = nextEvent<MessageReceipt>(alice, "message_receipt");
    const reply = nextEvent<Message>(alice, "message");
    assert.deepEqual(await alice.send("bob-id", {
      text: "status?",
      expectsReply: true,
      messageId: "ask-1",
    }), { id: "ask-1", delivered: true, deliveryState: "delivered" });
    assert.deepEqual(
      (({ messageId, status }) => ({ messageId, status }))(await receipt),
      { messageId: "ask-1", status: "receiver_received" },
    );
    assert.deepEqual(
      (({ id, replyTo, content }) => ({ id, replyTo, text: content.text }))(await reply),
      { id: "reply-1", replyTo: "ask-1", text: "done" },
    );

    const senderMessage = await alice.send("bob-id", { text: "cannot undo", messageId: "cancel-wrong-sender" });
    assert.equal(senderMessage.deliveryState, "delivered");
    assert.deepEqual(await bob.cancelMessage(senderMessage.id), {
      id: senderMessage.id,
      delivered: false,
      reason: "Message belongs to another sender",
      cancellationState: "wrong_sender",
    });
    assert.deepEqual(await alice.cancelMessage("cancel-unknown"), {
      id: "cancel-unknown",
      delivered: false,
      reason: "Message is unknown or no longer cancellable",
      cancellationState: "unknown",
    });

    await bob.disconnect();
    assert.deepEqual(await alice.cancelMessage(senderMessage.id), {
      id: senderMessage.id,
      delivered: false,
      reason: "Message was delivered, but its recipient is no longer connected",
      cancellationState: "not_cancellable",
    });
    assert.deepEqual(await alice.send("bob-id", { text: "queued", messageId: "mail-1" }), {
      id: "mail-1",
      delivered: true,
      deliveryState: "queued",
    });
    await alice.send("bob-id", { text: "cancel me", messageId: "mail-cancel" }).then(async (result) => {
      assert.equal(result.deliveryState, "queued");
      assert.deepEqual(await alice.cancelMessage("mail-cancel"), {
        id: "mail-cancel",
        delivered: true,
        cancellationState: "removed",
      });
    });
    assert.deepEqual(await alice.send("bob-id", { text: "cannot queue ask", messageId: "ask-offline", expectsReply: true }), {
      id: "ask-offline",
      delivered: false,
      reason: "Target session is not currently connected; blocking asks are not queued",
    });

    bob = new IntercomClient();
    clients.push(bob);
    bob.on("error", () => {});
    const queued = nextEvent<Message>(bob, "message");
    await bob.connect(registration("bob"), "bob-id");
    assert.deepEqual(
      (({ id, content, brokerReceivedAt, brokerDeliveredAt }) => ({ id, text: content.text, hasBrokerReceivedAt: typeof brokerReceivedAt === "number", hasBrokerDeliveredAt: typeof brokerDeliveredAt === "number" }))(await queued),
      { id: "mail-1", text: "queued", hasBrokerReceivedAt: true, hasBrokerDeliveredAt: true },
    );

    // A pending ask edge survives a same-ID socket replacement. The old
    // connection can disappear after delivery; the replacement may still
    // reply, while broker expiry/takeover checks remain in force.
    respondToAsks = false;
    await alice.send("bob-id", { text: "reconnect question", messageId: "ask-reconnect", expectsReply: true });
    await bob.disconnect();
    const replacement = new IntercomClient();
    clients.push(replacement);
    replacement.on("error", () => {});
    await replacement.connect(registration("bob"), "bob-id");
    const replacementReply = nextEvent<Message>(alice, "message");
    await replacement.send("alice-id", { text: "reconnect answer", messageId: "reply-reconnect", replyTo: "ask-reconnect" });
    assert.equal((await replacementReply).replyTo, "ask-reconnect");
  } finally {
    await Promise.all(clients.map((client) => client.disconnect().catch(() => undefined)));
    if (broker.exitCode === null) {
      broker.kill("SIGTERM");
      await once(broker, "exit").catch(() => undefined);
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("receipt bursts stay connected under socket backpressure", { timeout: 30_000 }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-intercom-receipt-burst-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const broker = await startBroker(agentDir);
  const sender = new IntercomClient();
  const receiver = new IntercomClient();
  sender.on("error", () => {});
  receiver.on("error", () => {});
  let received = 0;
  let resolveReceived!: () => void;
  const allReceived = new Promise<void>((resolve) => { resolveReceived = resolve; });
  receiver.on("message", (from, message) => {
    received += 1;
    // Match the extension's three lifecycle receipts. Sending them in one
    // burst also exercises net.Socket backpressure without weakening the
    // ordinary request rate limit.
    receiver.sendMessageReceipt({ messageId: message.id, status: "receiver_received", timestamp: Date.now() });
    receiver.sendMessageReceipt({ messageId: message.id, status: "acknowledged", timestamp: Date.now() });
    receiver.sendMessageReceipt({ messageId: message.id, status: "injected", timestamp: Date.now() });
    if (received === 128) resolveReceived();
  });
  try {
    await sender.connect(registration("burst-sender"), "burst-sender-id");
    await receiver.connect(registration("burst-receiver"), "burst-receiver-id");
    await Promise.all(Array.from({ length: 128 }, (_, index) => sender.send("burst-receiver-id", {
      messageId: `burst-${index}`,
      text: "x".repeat(512),
    })));
    await allReceived;
    // Let the broker drain the receipt burst before checking liveness. The
    // old shared bucket closed the receiver here after 240 frames.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(receiver.isConnected(), true);
    assert.ok((await sender.listSessions()).some((session) => session.id === "burst-receiver-id"));
  } finally {
    await sender.disconnect().catch(() => undefined);
    await receiver.disconnect().catch(() => undefined);
    if (broker.exitCode === null) {
      broker.kill("SIGTERM");
      await once(broker, "exit").catch(() => undefined);
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("mailbox ownership excludes the sender, rejects ambiguous names, and honors exact target IDs", { timeout: 30_000 }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-intercom-mailbox-security-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const broker = await startBroker(agentDir);
  const clients: IntercomClient[] = [];
  const makeClient = () => {
    const client = new IntercomClient();
    client.on("error", () => {});
    clients.push(client);
    return client;
  };
  const sender = makeClient();
  const target = makeClient();
  const impostor = makeClient();
  try {
    // The sender and target intentionally share the explicit name and cwd.
    await sender.connect(registration("worker"), "sender-id");
    await target.connect(registration("worker"), "target-id");
    await target.disconnect();
    assert.deepEqual(await sender.send("target-id", { text: "target-only", messageId: "target-only-1" }), {
      id: "target-only-1",
      delivered: true,
      deliveryState: "queued",
    });

    // With no other same-name session connected, the sender's reconnect must
    // still not claim its own queued outbound mail (the sender-identity guard,
    // rather than ambiguity, is what protects this case).
    await sender.disconnect();
    const senderReconnect = makeClient();
    await senderReconnect.connect(registration("worker"), "sender-id");
    await assertNoEvent(senderReconnect, "message");

    // A same-name peer keeps fallback identity ambiguous, but the exact target
    // ID must still receive the queued mail.
    await impostor.connect(registration("worker"), "impostor-id");
    const targetReconnect = makeClient();
    const targetMessage = nextEvent<Message>(targetReconnect, "message");
    await targetReconnect.connect(registration("worker"), "target-id");
    assert.equal((await targetMessage).id, "target-only-1");

    // With two live sessions sharing the target's explicit identity, neither
    // may claim fallback mail. Once one is gone, a reconnect can claim only
    // when that identity becomes unique.
    const duplicateTarget = makeClient();
    await duplicateTarget.connect(registration("duplicate"), "duplicate-target-id");
    await duplicateTarget.disconnect();
    const duplicateOne = makeClient();
    const duplicateTwo = makeClient();
    await duplicateOne.connect(registration("duplicate"), "duplicate-one-id");
    await duplicateTwo.connect(registration("duplicate"), "duplicate-two-id");
    assert.deepEqual(await senderReconnect.send("duplicate-target-id", { text: "ambiguous", messageId: "ambiguous-1" }), {
      id: "ambiguous-1",
      delivered: true,
      deliveryState: "queued",
    });
    await assertNoEvent(duplicateOne, "message");
    await assertNoEvent(duplicateTwo, "message");
    await duplicateOne.disconnect();
    const duplicateOneReconnect = makeClient();
    await duplicateOneReconnect.connect(registration("duplicate"), "duplicate-one-id");
    await assertNoEvent(duplicateOneReconnect, "message");
    await duplicateTwo.disconnect();
    const duplicateOneFinal = makeClient();
    const duplicateMessage = nextEvent<Message>(duplicateOneFinal, "message");
    await duplicateOneFinal.connect(registration("duplicate"), "duplicate-one-id");
    assert.equal((await duplicateMessage).id, "ambiguous-1");
  } finally {
    await Promise.all(clients.map((client) => client.disconnect().catch(() => undefined)));
    if (broker.exitCode === null) {
      broker.kill("SIGTERM");
      await once(broker, "exit").catch(() => undefined);
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("stable sender ID blocks renamed presence takeover while exact target ID still wins", { timeout: 30_000 }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-intercom-mailbox-id-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const broker = await startBroker(agentDir);
  const clients: IntercomClient[] = [];
  const makeClient = () => {
    const client = new IntercomClient();
    client.on("error", () => {});
    clients.push(client);
    return client;
  };
  const sender = makeClient();
  const target = makeClient();
  try {
    await sender.connect(registration("original-sender"), "stable-sender-id");
    await target.connect(registration("renamed-target"), "stable-target-id");
    await target.disconnect();
    assert.deepEqual(await sender.send("stable-target-id", { text: "must stay with target", messageId: "stable-id-mail" }), {
      id: "stable-id-mail",
      delivered: true,
      deliveryState: "queued",
    });

    // Presence can change the sender into the target's apparent identity.
    sender.updatePresence({ name: "renamed-target" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await sender.disconnect();
    const renamedSender = makeClient();
    await renamedSender.connect(registration("renamed-target"), "stable-sender-id");
    await assertNoEvent(renamedSender, "message");

    // Name fallback is now ambiguous, but the stable target ID remains an
    // authoritative mailbox claim and must take precedence.
    const targetReconnect = makeClient();
    const targetMessage = nextEvent<Message>(targetReconnect, "message");
    await targetReconnect.connect(registration("renamed-target"), "stable-target-id");
    assert.equal((await targetMessage).id, "stable-id-mail");
  } finally {
    await Promise.all(clients.map((client) => client.disconnect().catch(() => undefined)));
    if (broker.exitCode === null) {
      broker.kill("SIGTERM");
      await once(broker, "exit").catch(() => undefined);
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});
