import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import piIntercomExtension, {
  MAX_OUTBOUND_RECEIPTS,
  OUTBOUND_RECEIPT_RETENTION_MS,
  pruneOutboundReceipts,
} from "./index.ts";
import { IntercomClient } from "./broker/client.ts";
import type { BrokerMessage, SessionRegistration } from "./types.ts";

const intercomDir = fileURLToPath(new URL(".", import.meta.url));
const tsxDir = path.dirname(createRequire(import.meta.url).resolve("tsx"));
const tsxCli = path.join(tsxDir, "cli.mjs");
const tsxLoader = path.join(tsxDir, "loader.mjs");

function registration(name: string, cwd: string): SessionRegistration {
  return { name, cwd, model: "test-model", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now() };
}

async function startBroker(agentDir: string): Promise<ChildProcessWithoutNullStreams> {
  const broker = spawn(process.execPath, ["--import", tsxLoader, path.join(intercomDir, "broker", "broker.ts")], {
    cwd: intercomDir,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    // Ignore broker stdio so its long-lived daemon cannot keep the test runner
    // alive after the child process group is torn down.
    stdio: "ignore",
    detached: true,
  });
  const deadline = Date.now() + 5000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (broker.exitCode !== null || broker.signalCode !== null) {
      throw new Error(`broker exited before readiness (code=${broker.exitCode}, signal=${broker.signalCode})`);
    }
    const probe = new IntercomClient();
    try {
      await Promise.race([
        probe.connect(registration("readiness-probe", agentDir), "readiness-probe"),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("broker readiness probe timed out")), 200)),
      ]);
      await probe.disconnect();
      return broker;
    } catch (error) {
      lastError = error;
      await probe.disconnect().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error(`broker did not become ready within 5000ms: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function stopBroker(broker: ChildProcessWithoutNullStreams): Promise<void> {
  if (broker.exitCode !== null) return;
  const exited = once(broker, "exit").then(() => undefined);
  try { process.kill(-broker.pid!, "SIGTERM"); } catch { broker.kill("SIGTERM"); }
  await Promise.race([
    exited,
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ]);
  // tsx may leave its worker child alive after the launcher exits.
  try { process.kill(-broker.pid!, "SIGKILL"); } catch { if (broker.exitCode === null) broker.kill("SIGKILL"); }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(predicate(), true, "timed out waiting for condition");
}

function makePi() {
  const eventHandlers = new Map<string, Array<(...args: any[]) => any>>();
  const extensionEvents = new EventEmitter();
  // Pi's event bus returns an unsubscribe function from `on`; model that
  // contract so session_shutdown reaches client and timer cleanup.
  const events = {
    on(event: string, listener: (...args: any[]) => void) {
      extensionEvents.on(event, listener);
      return () => extensionEvents.off(event, listener);
    },
    emit(event: string, ...args: any[]) { return extensionEvents.emit(event, ...args); },
  };
  const pi: any = {
    events,
    tools: [] as any[],
    entries: [] as any[],
    messages: [] as any[],
    messageOptions: [] as any[],
    commands: new Map<string, any>(),
    shortcuts: new Map<string, any>(),
    getSessionName: () => "handler-self",
    registerTool(tool: any) { this.tools.push(tool); },
    registerMessageRenderer() {},
    registerCommand(name: string, command: any) { this.commands.set(name, command); },
    registerShortcut(name: string, shortcut: any) { this.shortcuts.set(name, shortcut); },
    appendEntry(type: string, data: unknown) { this.entries.push({ type, data }); },
    sendMessage(message: unknown, options?: unknown) {
      this.messages.push(message);
      this.messageOptions.push(options);
    },
    on(event: string, handler: (...args: any[]) => any) {
      const handlers = eventHandlers.get(event) ?? [];
      handlers.push(handler);
      eventHandlers.set(event, handlers);
    },
    async emitPi(event: string, ...args: any[]) {
      for (const handler of eventHandlers.get(event) ?? []) await handler(...args);
    },
  };
  return pi;
}

function text(result: any): string {
  return result.content?.[0]?.text ?? "";
}

test("outbound receipt pruning is bounded, deterministic, and preserves current/pending entries", () => {
  const now = 10_000;
  const receipts = new Map<string, { status: "acknowledged" | "queued"; timestamp: number }>();
  for (let index = 0; index < MAX_OUTBOUND_RECEIPTS + 32; index++) {
    receipts.set(`terminal-${index}`, { status: "acknowledged", timestamp: now });
  }
  receipts.set("current", { status: "acknowledged", timestamp: now - OUTBOUND_RECEIPT_RETENTION_MS - 1 });
  receipts.set("pending", { status: "queued", timestamp: now - OUTBOUND_RECEIPT_RETENTION_MS - 1 });

  pruneOutboundReceipts(receipts, now, "current");
  assert.equal(receipts.size, MAX_OUTBOUND_RECEIPTS);
  assert.equal(receipts.has("current"), true);
  assert.equal(receipts.has("pending"), true);
  assert.equal(receipts.has("terminal-0"), false, "oldest terminal entry is evicted first");

  pruneOutboundReceipts(receipts, now + OUTBOUND_RECEIPT_RETENTION_MS + 1);
  assert.equal(receipts.has("current"), false, "inactive current entries expire after the waiter ends");
  assert.equal(receipts.has("pending"), true, "pending receipt remains useful until terminal or size pressure");
});

test("contact_supervisor is conditional and suppressed when the native supervisor channel is present", () => {
  const keys = [
    "PI_SUBAGENT_ORCHESTRATOR_TARGET",
    "PI_SUBAGENT_RUN_ID",
    "PI_SUBAGENT_CHILD_AGENT",
    "PI_SUBAGENT_CHILD_INDEX",
    "PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR",
  ] as const;
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.PI_SUBAGENT_ORCHESTRATOR_TARGET = "supervisor";
    process.env.PI_SUBAGENT_RUN_ID = "run-1";
    process.env.PI_SUBAGENT_CHILD_AGENT = "worker";
    process.env.PI_SUBAGENT_CHILD_INDEX = "0";
    process.env.PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR = "/tmp/native-supervisor";
    const pi = makePi();
    piIntercomExtension(pi);
    assert.equal(pi.tools.some((tool: any) => tool.name === "contact_supervisor"), false);

    delete process.env.PI_SUBAGENT_SUPERVISOR_CHANNEL_DIR;
    const fallback = makePi();
    piIntercomExtension(fallback);
    assert.equal(fallback.tools.some((tool: any) => tool.name === "contact_supervisor"), true);
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("contact_supervisor keeps an oversized reply within model-visible bounds", { concurrency: false, timeout: 30_000 }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-contact-bounds-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const metadataKeys = [
    "PI_SUBAGENT_ORCHESTRATOR_TARGET",
    "PI_SUBAGENT_RUN_ID",
    "PI_SUBAGENT_CHILD_AGENT",
    "PI_SUBAGENT_CHILD_INDEX",
  ] as const;
  const previousMetadata = new Map(metadataKeys.map((key) => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_SUBAGENT_ORCHESTRATOR_TARGET = "supervisor";
  process.env.PI_SUBAGENT_RUN_ID = "run-bounds";
  process.env.PI_SUBAGENT_CHILD_AGENT = "worker";
  process.env.PI_SUBAGENT_CHILD_INDEX = "0";
  const broker = await startBroker(agentDir);
  const supervisor = new IntercomClient();
  supervisor.on("error", () => {});
  const pi = makePi();
  const cwd = process.cwd();
  const ctx: any = {
    cwd,
    hasUI: false,
    model: { id: "test-model" },
    isIdle: () => true,
    sessionManager: { getSessionId: () => "worker-id" },
  };
  try {
    supervisor.on("message", (from, message) => {
      if (message.expectsReply) {
        void supervisor.send(from.id, {
          messageId: `reply-${message.id}`,
          text: "😀".repeat(8_000),
          replyTo: message.id,
        });
      }
    });
    await supervisor.connect(registration("supervisor", cwd), "supervisor-id");
    piIntercomExtension(pi);
    await pi.emitPi("session_start", {}, ctx);
    await waitFor(() => pi.tools.length > 0);
    const contact = pi.tools.find((tool: any) => tool.name === "contact_supervisor");
    assert.ok(contact, "contact_supervisor should be registered for managed metadata");
    const result = await contact.execute("contact-bounds", {
      reason: "need_decision",
      message: "Please decide.",
    }, undefined, () => {}, ctx);
    assert.ok(Buffer.byteLength(text(result), "utf8") <= 16 * 1024);
    assert.match(text(result), /Intercom context truncated/);
  } finally {
    await pi.emitPi("session_shutdown").catch(() => undefined);
    await supervisor.disconnect().catch(() => undefined);
    await stopBroker(broker);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    for (const key of metadataKeys) {
      const value = previousMetadata.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("managed worker startup steers queued mail until the Herd task starts", { concurrency: false, timeout: 30_000 }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-managed-startup-"));
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-managed-cwd-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousPaneId = process.env.HERDR_PANE_ID;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HERDR_PANE_ID = "managed-pane";
  mkdirSync(path.join(cwd, ".pi", "runtime"), { recursive: true });
  writeFileSync(path.join(cwd, ".pi", "runtime", "herdmesh-owner-managed-pane.json"), JSON.stringify({ managedWorker: true }));
  const broker = await startBroker(agentDir);
  const sender = new IntercomClient();
  const target = new IntercomClient();
  sender.on("error", () => {});
  target.on("error", () => {});
  const pi = makePi();
  const ctx: any = {
    cwd,
    hasUI: false,
    model: { id: "test-model" },
    isIdle: () => true,
    sessionManager: { getSessionId: () => "managed-id" },
  };
  try {
    await sender.connect(registration("sender", cwd), "sender-id");
    await target.connect(registration("managed-worker", cwd), "managed-id");
    await target.disconnect();
    assert.equal((await sender.send("managed-id", { text: "queued before task", messageId: "startup-mail" })).deliveryState, "queued");

    piIntercomExtension(pi);
    await pi.emitPi("session_start", {}, ctx);
    await waitFor(() => pi.messages.length > 0);
    assert.equal(pi.messageOptions[0]?.triggerTurn, undefined);
    assert.equal(pi.messageOptions[0]?.deliverAs, "steer");

    // Subsequent inbound mail follows the normal policy after the Herd task
    // boundary has been observed.
    await pi.emitPi("agent_start");
  } finally {
    await pi.emitPi("session_shutdown").catch(() => undefined);
    await sender.disconnect().catch(() => undefined);
    await target.disconnect().catch(() => undefined);
    await stopBroker(broker);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousPaneId === undefined) delete process.env.HERDR_PANE_ID;
    else process.env.HERDR_PANE_ID = previousPaneId;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

/** Directly exercises the public intercom handler switch against a real broker. */
test("intercom handler actions expose concise outbound metadata and validation errors", { concurrency: false, timeout: 30_000 }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-handler-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const broker = await startBroker(agentDir);
  let peer = new IntercomClient();
  const peerName = `handler-peer-${"😀".repeat(30)}`;
  const rosterPeers: IntercomClient[] = [];
  const pi = makePi();
  const cwd = process.cwd();
  const ctx: any = {
    cwd,
    hasUI: false,
    model: { id: "test-model" },
    isIdle: () => true,
    sessionManager: { getSessionId: () => "self-id" },
  };

  try {
    piIntercomExtension(pi);
    await pi.emitPi("session_start", {}, ctx);
    await waitFor(() => pi.tools.length > 0);
    for (let attempt = 0; ; attempt++) {
      try {
        await peer.connect(registration(peerName, cwd), "peer-id");
        break;
      } catch (error) {
        if (attempt >= 50) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    peer.on("message", (from, message) => {
      if (message.expectsReply) {
        void peer.send(from.id, { messageId: `reply-${message.id}`, text: "ack", replyTo: message.id });
      }
    });
    const handler = pi.tools.find((tool: any) => tool.name === "intercom");
    assert.ok(handler, "public intercom tool should be registered");
    const execute = (params: any, signal?: AbortSignal) => handler.execute("test-call", params, signal, () => {}, ctx);

    const status = await execute({ action: "status" });
    assert.match(text(status), /Connected: Yes/);
    assert.match(text(status), /Active sessions: 2/);
    const list = await execute({ action: "list" });
    assert.match(text(list), /handler-self/);
    assert.match(text(list), /handler-peer/);
    const listCwd = await execute({ action: "list-cwd" });
    assert.match(text(listCwd), /handler-peer/);

    for (let index = 0; index < 52; index += 1) {
      const rosterPeer = new IntercomClient();
      rosterPeer.on("error", () => {});
      const rosterName = `${"😀漢字".repeat(20)}-${index}`;
      await rosterPeer.connect(registration(rosterName, cwd), `roster-${index}`);
      rosterPeers.push(rosterPeer);
    }
    const largeList = await execute({ action: "list" });
    assert.ok(Buffer.byteLength(text(largeList), "utf8") <= 16 * 1024);
    assert.ok(text(largeList).split("\n").length <= 64);
    assert.doesNotMatch(text(largeList), /\\n/);
    assert.match(text(largeList), /😀/);
    assert.match(text(largeList), /omitted/);
    const largeListCwd = await execute({ action: "list-cwd" });
    assert.ok(Buffer.byteLength(text(largeListCwd), "utf8") <= 16 * 1024);
    assert.ok(text(largeListCwd).split("\n").length <= 64);
    assert.doesNotMatch(text(largeListCwd), /\\n/);
    assert.match(text(largeListCwd), /😀/);
    assert.match(text(largeListCwd), /omitted/);
    // Keep the roster connections alive through the rest of the scenario.
    // Disconnecting 52 clients here creates a broker join/leave storm that can
    // race the next send and make this otherwise unrelated stress test flaky.
    const stressStatus = await execute({ action: "status" });
    assert.match(text(stressStatus), /Connected: Yes/);
    assert.match(text(stressStatus), /Active sessions: 54/);

    const sent = await execute({ action: "send", to: "peer-id", message: "hello" });
    assert.equal(sent.details.delivered, true);
    assert.match(sent.details.messageId, /^[0-9a-f-]{36}$/);
    assert.equal(sent.details.deliveryState, "delivered");
    assert.equal(typeof sent.details.sentAt, "number");
    assert.equal(typeof sent.details.deliveredAt, "number");
    assert.match(text(sent), new RegExp(`messageId=${sent.details.messageId}`));

    const cancelled = await execute({ action: "cancel", messageId: sent.details.messageId });
    assert.equal(cancelled.details.delivered, true);
    assert.equal(cancelled.details.cancellationState, "requested");
    assert.match(text(cancelled), /Cancellation requested/);
    assert.match(text(cancelled), new RegExp(sent.details.messageId));

    await peer.disconnect();
    const queued = await execute({ action: "send", to: "peer-id", message: "offline mail" });
    assert.equal(queued.details.delivered, true);
    assert.equal(queued.details.deliveryState, "queued");
    peer = new IntercomClient();
    peer.on("error", () => {});
    peer.on("message", (from, message) => {
      if (message.expectsReply) {
        const replyText = message.content.text === "large question" ? "😀".repeat(8_000) : "ack";
        void peer.send(from.id, { messageId: `reply-${message.id}`, text: replyText, replyTo: message.id });
      }
    });
    await peer.connect(registration(peerName, cwd), "peer-id");
    const ask = await execute({ action: "ask", to: "peer-id", message: "question" });
    assert.equal(ask.details.delivered, true);
    assert.match(ask.details.messageId, /^[0-9a-f-]{36}$/);
    assert.equal(typeof ask.details.sentAt, "number");
    assert.equal(typeof ask.details.deliveredAt, "number");
    assert.match(text(ask), new RegExp(`messageId=${ask.details.messageId}`));

    const largeAsk = await execute({ action: "ask", to: "peer-id", message: "large question" });
    assert.ok(Buffer.byteLength(text(largeAsk), "utf8") <= 16 * 1024);
    assert.match(text(largeAsk), /Intercom context truncated/);

    await peer.send("self-id", { messageId: "incoming-ask", text: "please answer", expectsReply: true });
    await peer.send("self-id", { messageId: "incoming-ask-2", text: "please answer too", expectsReply: true });
    await waitFor(() => pi.messages.some((item: any) => item.details?.message?.id === "incoming-ask-2"));
    for (const messageId of ["incoming-ask", "incoming-ask-2"]) {
      const delivered = pi.messages.find((item: any) => item.details?.message?.id === messageId) as any;
      assert.ok(delivered, `expected inbound ask ${messageId}`);
      assert.match(delivered.content, new RegExp(`replyTo: ${JSON.stringify(messageId)}`));
    }
    const pending = await execute({ action: "pending" });
    assert.match(text(pending), /incoming-ask/);
    assert.match(text(pending), /incoming-ask-2/);
    const reply = await execute({ action: "reply", replyTo: "incoming-ask", message: "answer" });
    assert.equal(reply.details.delivered, true);
    assert.equal(reply.details.replyTo, "incoming-ask");
    assert.equal(typeof reply.details.sentAt, "number");
    assert.match(text(reply), new RegExp(`messageId=${reply.details.messageId}`));
    const replyTwo = await execute({ action: "reply", replyTo: "incoming-ask-2", message: "answer too" });
    assert.equal(replyTwo.details.delivered, true);
    assert.equal(replyTwo.details.replyTo, "incoming-ask-2");

    const pendingBeforeStress = pi.messages.length;
    const stressCount = 128;
    await Promise.all(Array.from({ length: stressCount }, (_, index) => peer.send("self-id", {
      messageId: `pending-${"😀".repeat(35)}-${index}`,
      text: `pending body ${"漢字😀".repeat(40)}`,
      expectsReply: true,
    })));
    await waitFor(() => pi.messages.length >= pendingBeforeStress + stressCount);
    const largePending = await execute({ action: "pending" });
    assert.ok(Buffer.byteLength(text(largePending), "utf8") <= 16 * 1024);
    assert.ok(text(largePending).split("\n").length <= 34);
    assert.doesNotMatch(text(largePending), /\\n/);
    assert.match(text(largePending), /😀/);
    assert.match(text(largePending), /pending asks omitted|pending rows omitted/);

    for (const [params, expected] of [
      [{ action: "send", to: "peer-id" }, /missing 'message'/i],
      [{ action: "ask", to: "peer-id" }, /missing 'message'/i],
      [{ action: "reply" }, /Missing 'message'/],
      [{ action: "cancel" }, /Missing 'messageId'/],
      [{ action: "send", to: "self-id", message: "loop" }, /current session/],
      [{ action: "ask", to: "missing-peer", message: "question" }, /not currently connected/],
    ] as const) {
      const result = await execute(params);
      assert.equal(result.details.error, true, text(result));
      assert.match(text(result), expected);
    }
  } finally {
    await pi.emitPi("session_shutdown").catch(() => undefined);
    for (const rosterPeer of rosterPeers) await rosterPeer.disconnect().catch(() => undefined);
    await peer.disconnect().catch(() => undefined);
    await stopBroker(broker);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("session shutdown is terminal and stale lifecycle events do not reconnect or touch the UI", { concurrency: false, timeout: 30_000 }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-shutdown-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousSessionId = process.env.PI_INTERCOM_SESSION_ID;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const broker = await startBroker(agentDir);
  const pi = makePi();
  const cwd = process.cwd();
  const ctx: any = {
    cwd, hasUI: false, model: { id: "test-model" }, isIdle: () => true,
    sessionManager: { getSessionId: () => "shutdown-id" },
  };
  try {
    piIntercomExtension(pi);
    await pi.emitPi("session_start", {}, ctx);
    await waitFor(() => pi.tools.length > 0);
    await pi.emitPi("session_shutdown");
    assert.equal(process.env.PI_INTERCOM_SESSION_ID, previousSessionId);
    await pi.emitPi("agent_start");
    await pi.emitPi("tool_execution_start", { toolCallId: "stale", toolName: "intercom" });
    const handler = pi.tools.find((tool: any) => tool.name === "intercom");
    const result = await handler.execute("shutdown-call", { action: "status" }, undefined, () => {}, ctx);
    assert.equal(result.details.error, true);
    assert.match(text(result), /Intercom not connected: Intercom shutting down/);
  } finally {
    await pi.emitPi("session_shutdown").catch(() => undefined);
    await stopBroker(broker);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousSessionId === undefined) delete process.env.PI_INTERCOM_SESSION_ID;
    else process.env.PI_INTERCOM_SESSION_ID = previousSessionId;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("non-UI busy sessions refuse inbound work and UI commands remain safe at the boundary", { concurrency: false, timeout: 30_000 }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-boundaries-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const broker = await startBroker(agentDir);
  const peer = new IntercomClient();
  peer.on("error", () => {});
  const pi = makePi();
  const cwd = process.cwd();
  let idleChecks = 0;
  const ctx: any = {
    cwd, hasUI: false, model: { id: "test-model" }, isIdle: () => { idleChecks += 1; return false; },
    sessionManager: { getSessionId: () => "boundary-self" },
  };
  const sentReplies: any[] = [];
  try {
    await peer.connect(registration("boundary-peer", cwd), "boundary-peer");
    peer.on("message", (_from, message) => sentReplies.push(message));
    const targetJoined = once(peer, "session_joined");
    piIntercomExtension(pi);
    await pi.emitPi("session_start", {}, ctx);
    await waitFor(() => pi.tools.length > 0);
    await targetJoined;
    const roster = await peer.listSessions();
    assert.equal(roster.some((item) => item.id === "boundary-self"), true, JSON.stringify(roster));
    const busyDelivery = await peer.send("boundary-self", { messageId: "busy-mail", text: "please help" });
    assert.equal(busyDelivery.delivered, true, JSON.stringify(busyDelivery));
    assert.equal(busyDelivery.deliveryState, "delivered", JSON.stringify(busyDelivery));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(idleChecks > 0, "inbound handler should inspect idle state");
    // Busy non-UI sessions do not inject a turn; any best-effort refusal is
    // broker-dependent and intentionally not required for this boundary.
    assert.equal(pi.messages.length, 0);

    const notifications: string[] = [];
    const uiEditor: any = {
      value: "existing",
      getEditorText() { return this.value; },
      setEditorText(value: string) { this.value = value; },
      notify(message: string) { notifications.push(message); },
      async custom() { return undefined; },
    };
    const uiCtx = { ...ctx, hasUI: true, mode: "tui", ui: uiEditor };
    await pi.commands.get("intercom-id").handler([], uiCtx);
    assert.match(uiEditor.value, /intercom\(\{ action: "send"/);
    await pi.commands.get("intercom").handler([], uiCtx);
    assert.equal(pi.messages.length, 0);

    const handler = pi.tools.find((tool: any) => tool.name === "intercom");
    const invalid = await handler.execute("invalid", {
      action: "send", to: "boundary-peer", message: "x", attachments: [{ type: "file", name: "😀".repeat(300), content: "c" }],
    }, undefined, () => {}, ctx);
    assert.equal(invalid.details.error, true);
    assert.match(text(invalid), /Invalid Intercom input/);
    const missingCwd = await handler.execute("missing-cwd", {
      action: "send", to: "boundary-peer", message: "x", openProjectPaneIfMissing: true,
    }, undefined, () => {}, ctx);
    assert.equal(missingCwd.details.error, true);
    assert.match(text(missingCwd), /requires a target cwd/);
    const controller = new AbortController();
    controller.abort();
    const cancelled = await handler.execute("cancelled", { action: "ask", to: "boundary-peer", message: "x" }, controller.signal, () => {}, ctx);
    assert.equal(cancelled.details.error, true);
    assert.match(text(cancelled), /Cancelled/);
  } finally {
    await pi.emitPi("session_shutdown").catch(() => undefined);
    await peer.disconnect().catch(() => undefined);
    await stopBroker(broker);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("contact_supervisor surfaces deterministic timeout and cancellation failures", { concurrency: false, timeout: 30_000 }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-supervisor-failures-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const keys = ["PI_SUBAGENT_ORCHESTRATOR_TARGET", "PI_SUBAGENT_RUN_ID", "PI_SUBAGENT_CHILD_AGENT", "PI_SUBAGENT_CHILD_INDEX", "PI_INTERCOM_ASK_TIMEOUT_MS"] as const;
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_SUBAGENT_ORCHESTRATOR_TARGET = "supervisor-id";
  process.env.PI_SUBAGENT_RUN_ID = "run-failures";
  process.env.PI_SUBAGENT_CHILD_AGENT = "worker";
  process.env.PI_SUBAGENT_CHILD_INDEX = "0";
  process.env.PI_INTERCOM_ASK_TIMEOUT_MS = "25";
  const broker = await startBroker(agentDir);
  const supervisor = new IntercomClient();
  supervisor.on("error", () => {});
  const pi = makePi();
  const cwd = process.cwd();
  const ctx: any = { cwd, hasUI: false, model: { id: "test-model" }, isIdle: () => true, sessionManager: { getSessionId: () => "worker-failures" } };
  try {
    await supervisor.connect(registration("supervisor", cwd), "supervisor-id");
    piIntercomExtension(pi);
    await pi.emitPi("session_start", {}, ctx);
    await waitFor(() => pi.tools.length > 0);
    const contact = pi.tools.find((tool: any) => tool.name === "contact_supervisor");
    const timedOut = await contact.execute("timeout", { reason: "need_decision", message: "No response" }, undefined, () => {}, ctx);
    assert.equal(timedOut.details.error, true);
    assert.match(text(timedOut), /within 25ms|Failed: No reply/);

    let activeController: AbortController | null = null;
    supervisor.on("message", () => activeController?.abort());
    activeController = new AbortController();
    const cancelled = await contact.execute("cancel", { reason: "need_decision", message: "Cancel me" }, activeController.signal, () => {}, ctx);
    assert.equal(cancelled.details.error, true);
    assert.match(text(cancelled), /Cancelled/);
  } finally {
    await pi.emitPi("session_shutdown").catch(() => undefined);
    await supervisor.disconnect().catch(() => undefined);
    await stopBroker(broker);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(agentDir, { recursive: true, force: true });
  }
});
