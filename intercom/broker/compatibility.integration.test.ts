import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { IntercomClient } from "./client.ts";
import type { Message, MessageReceipt, SessionInfo, SessionRegistration } from "../types.ts";

const intercomDir = path.resolve(process.cwd(), "intercom");
const tsxCli = path.resolve(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");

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

    bob.on("message", (from: SessionInfo, message: Message) => {
      bob.sendMessageReceipt({ messageId: message.id, status: "receiver_received", timestamp: Date.now() });
      if (message.expectsReply) {
        void bob.send(from.id, { text: "done", replyTo: message.id, messageId: "reply-1" }).catch(() => undefined);
      }
    });
    const receipt = nextEvent<MessageReceipt>(alice, "message_receipt");
    const reply = nextEvent<Message>(alice, "message");
    assert.deepEqual(await alice.send("bob-id", {
      text: "status?",
      expectsReply: true,
      messageId: "ask-1",
    }), { id: "ask-1", delivered: true });
    assert.deepEqual(
      (({ messageId, status }) => ({ messageId, status }))(await receipt),
      { messageId: "ask-1", status: "receiver_received" },
    );
    assert.deepEqual(
      (({ id, replyTo, content }) => ({ id, replyTo, text: content.text }))(await reply),
      { id: "reply-1", replyTo: "ask-1", text: "done" },
    );

    await bob.disconnect();
    assert.deepEqual(await alice.send("bob-id", { text: "queued", messageId: "mail-1" }), {
      id: "mail-1",
      delivered: true,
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
      (({ id, content }) => ({ id, text: content.text }))(await queued),
      { id: "mail-1", text: "queued" },
    );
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
