import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHerdmeshExtension, formatCompletionMessage } from "./herdmesh/extension.ts";
import { createOperation, parseCompletionReport } from "./herdmesh/lifecycle.ts";
import { readRegistry, registryPath, writeRegistry } from "./herdmesh/registry.ts";
import { readResults, commitResult, findResult } from "./herdmesh/result-store.ts";

class FakeHerdr {
  constructor() {
    this.calls = [];
    this.live = new Map([["parent", { agent: "parent", name: "parent", pane_id: "parent-pane", agent_status: "idle" }]]);
    this.output = new Map();
    this.readSequences = new Map();
    this.pending = new Map();
    this.closedPanes = [];
    this.nextPane = 1;
    this.failStart = false;
    this.failStartNames = new Set();
    this.startDelayMs = 0;
    this.onStart = undefined;
    this.intercomRoster = [];
    this.activeStarts = 0;
    this.maxActiveStarts = 0;
    this.readDelayMs = 0;
    this.sendKeysDelayMs = 0;
    this.promptDelayMs = 0;
    this.failPrompt = false;
    this.failSendKeys = false;
  }

  async run(args, options = {}) {
    this.calls.push({ args: [...args], options });
    if (args[0] === "tab" && args[1] === "create") {
      const paneId = `worker-pane-${this.nextPane++}`;
      const tabId = `worker-tab-${this.nextPane}`;
      return { tab: { tab_id: tabId }, root_pane: { pane_id: paneId } };
    }
    if (args[0] === "pane" && args[1] === "split") {
      return { pane_id: `worker-pane-${this.nextPane++}` };
    }
    if (args[0] === "agent" && args[1] === "start") {
      const name = args[2];
      this.activeStarts++;
      this.maxActiveStarts = Math.max(this.maxActiveStarts, this.activeStarts);
      try {
        const paneId = args[args.indexOf("--pane") + 1];
        if (this.onStart) await this.onStart(name, paneId);
        if (this.startDelayMs) await new Promise((resolve) => setTimeout(resolve, this.startDelayMs));
        if (this.failStart || this.failStartNames.has(name)) throw new Error(`fake start failure: ${name}`);
        this.live.set(name, { agent: name, name, pane_id: paneId, agent_status: "working" });
        return { ok: true };
      } finally {
        this.activeStarts--;
      }
    }
    if (args[0] === "agent" && args[1] === "list") return { agents: [...this.live.values()] };
    if (args[0] === "agent" && args[1] === "read") {
      if (this.readDelayMs) await new Promise((resolve) => setTimeout(resolve, this.readDelayMs));
      const sequence = this.readSequences.get(args[2]);
      if (sequence?.length) return sequence.shift();
      return this.output.get(args[2]) ?? "";
    }
    if (args[0] === "agent" && args[1] === "wait") return { ok: true };
    if (args[0] === "agent" && args[1] === "send-keys") {
      if (this.sendKeysDelayMs) await new Promise((resolve) => setTimeout(resolve, this.sendKeysDelayMs));
      if (this.failSendKeys) throw new Error("fake ESC failure");
      return { ok: true };
    }
    if (args[0] === "pane" && args[1] === "close") {
      this.closedPanes.push(args[2]);
      for (const [name, agent] of this.live) if (agent.pane_id === args[2]) this.live.delete(name);
      return { ok: true };
    }
    if (args[0] === "agent" && args[1] === "prompt") {
      const name = args[2];
      // Exercise closeChild's fast fallback without sleeping through its production grace period.
      if (args[3] === "/exit") throw new Error("fake exit unavailable");
      if (!args.includes("--wait")) {
        if (this.promptDelayMs) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, this.promptDelayMs);
            if (options.signal) {
              if (options.signal.aborted) { clearTimeout(timer); reject(new Error("Operation aborted")); return; }
              options.signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("Operation aborted")); }, { once: true });
            }
          });
        }
        if (this.failPrompt) { this.failPrompt = false; throw new Error("fake prompt failure"); }
        return { ok: true };
      }
      return new Promise((resolve, reject) => {
        const entry = { resolve, reject, signal: options.signal };
        this.pending.set(name, entry);
        if (options.signal) {
          if (options.signal.aborted) {
            this.pending.delete(name);
            reject(new Error("Operation aborted"));
          } else options.signal.addEventListener("abort", () => {
            if (this.pending.get(name) !== entry) return;
            this.pending.delete(name);
            reject(new Error("Operation aborted"));
          }, { once: true });
        }
      });
    }
    return { ok: true };
  }

  complete(name, state, raw) {
    const agent = this.live.get(name);
    if (agent) agent.agent_status = state;
    this.output.set(name, raw);
    const pending = this.pending.get(name);
    if (pending) {
      this.pending.delete(name);
      pending.resolve({ ok: true });
    }
  }
}

class MockExtensionAPI {
  constructor() {
    this.tools = new Map();
    this.handlers = new Map();
    this.messages = [];
    this.renderers = new Map();
    this.activeTools = [];
  }
  registerTool(tool) { this.tools.set(tool.name, tool); this.activeTools.push(tool.name); }
  getActiveTools() { return [...this.activeTools]; }
  setActiveTools(names) { this.activeTools = [...new Set(names)].filter((name) => this.tools.has(name)); }
  on(event, handler) { this.handlers.set(event, handler); }
  sendMessage(message, options) { this.messages.push({ message, options }); }
  registerMessageRenderer(type, renderer) { this.renderers.set(type, renderer); }
  async emit(event, payload = {}, ctx = {}) {
    const handler = this.handlers.get(event);
    return handler?.(payload, ctx);
  }
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for lifecycle settlement");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function withHarness(fn) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-e2e-"));
  const savedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("HERDR_")));
  for (const key of Object.keys(process.env)) if (key.startsWith("HERDR_")) delete process.env[key];
  process.env.HERDR_PANE_ID = "parent-pane";
  process.env.HERDR_WORKSPACE_ID = "workspace-1";
  const herdr = new FakeHerdr();
  const pi = new MockExtensionAPI();
  createHerdmeshExtension({ runner: herdr.run.bind(herdr), listIntercom: async () => herdr.intercomRoster, stalePaneGraceMs: 20 })(pi);
  const ctx = { cwd };
  await pi.emit("session_start", {}, ctx);
  const execute = (name, params, signal = new AbortController().signal) =>
    pi.tools.get(name).execute("test-call", params, signal, undefined, ctx);
  try {
    return await fn({ cwd, herdr, pi, ctx, execute });
  } finally {
    for (const key of Object.keys(process.env)) if (key.startsWith("HERDR_")) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function spawnedName(result) { return result.details.agent.name; }
function completionRaw(files = ["worker.ts"]) {
  return JSON.stringify({ outcome: "completed", files, checks: ["fake test"], risks: [] });
}

 test("ephemeral spawn completion notifies and cleans registry", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const result = await execute("herd_spawn", { task: "ephemeral task", notify: "always" });
  const name = spawnedName(result);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd).length === 0);
  assert.equal(pi.messages.length, 1);
  assert.equal(pi.messages[0].message.customType, "herdmesh_complete");
  assert.equal(pi.messages[0].message.details.report.outcome, "completed");
  assert.ok(herdr.closedPanes.includes(result.details.agent.paneId));
}));

 test("persistent spawn completion retains terminal operation details", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const result = await execute("herd_spawn", { task: "persistent task", persistent: true, notify: "always" });
  const name = spawnedName(result);
  const operationId = result.details.operation.operationId;
  herdr.complete(name, "idle", completionRaw(["persistent.ts"]));
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  const agent = readRegistry(cwd)[0];
  assert.equal(agent.state, "idle");
  assert.equal(agent.activeOperation.operationId, operationId);
  assert.equal(pi.messages[0].message.customType, "herdmesh_complete");
  assert.equal(pi.messages[0].message.details.operation.operationId, operationId);
  assert.deepEqual(pi.messages[0].message.details.report.files, ["persistent.ts"]);
  assert.ok(Buffer.byteLength(JSON.stringify({ content: pi.messages[0].message.content, details: pi.messages[0].message.details }), "utf8") <= 16 * 1024);
}));

test("spawn aligns Pi/intercom name and teaches direct peer coordination", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { name: "ping-player", task: "play directly with pong", persistent: true });
  const start = herdr.calls.find(({ args }) => args[0] === "agent" && args[1] === "start");
  assert.deepEqual(start.args.slice(-2), ["--name", "ping-player"]);
  const prompt = herdr.calls.find(({ args }) => args[0] === "agent" && args[1] === "prompt");
  assert.match(prompt.args[3], /Your Pi\/intercom session name is ping-player/);
  assert.match(prompt.args[3], /Direct worker-peer Intercom remains name-based: use each peer's explicit session name/);
  assert.match(prompt.args[3], /Parent Herdr pane ID: parent-pane\. Use this only as the target passed to herd_send for blockers; it is not an Intercom session target\./);
  assert.match(prompt.args[3], /Parent Intercom identity: (?:unavailable|(?:name|session ID) )/);
  assert.match(prompt.args[3], /Direct worker-peer Intercom remains name-based/);
  assert.match(prompt.args[3], /\[HERDMESH_OPERATION:[0-9a-f-]{36}\]$/i);
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.state === "idle");
}));

 test("spawn and send details drop max-size payloads but retain operation UUIDs", async () => withHarness(async ({ herdr, execute }) => {
  const task = "😀".repeat(16_000);
  const spawned = await execute("herd_spawn", { task, name: "bounded-send", persistent: true });
  const spawnId = spawned.details.operation.operationId;
  assert.match(spawnId, /^[0-9a-f-]{36}$/i);
  assert.equal(spawned.details.operation.task, undefined);
  assert.equal(spawned.details.agent.task, `${"😀".repeat(63)}…`);
  assert.ok(Buffer.byteLength(spawned.details.agent.task, "utf8") <= 256);
  assert.ok(Buffer.byteLength(JSON.stringify(spawned.details), "utf8") <= 16 * 1024);
  assert.match(spawned.content[0].text, new RegExp(spawnId, "i"));
  const message = "🚀".repeat(16_000);
  const sent = await execute("herd_send", { target: "bounded-send", message });
  assert.equal(sent.details.operation, undefined, "steering an active worker has no new operation");
  assert.equal(sent.details.message.length < message.length, true);
  assert.ok(Buffer.byteLength(JSON.stringify(sent.details), "utf8") <= 16 * 1024);
  herdr.complete("bounded-send", "idle", completionRaw());
  await execute("herd_close", { target: "bounded-send" });
}));

test("spawn start exposes the complete operation UUID", async () => withHarness(async ({ execute }) => {
  const spawned = await execute("herd_spawn", { task: "full operation id", persistent: true });
  const operationId = spawned.details.operation.operationId;
  assert.match(operationId, /^[0-9a-f-]{36}$/i);
  assert.match(spawned.content[0].text, new RegExp(operationId, "i"));
  assert.deepEqual(spawned.details.operationIds, [operationId]);
  await execute("herd_close", { target: spawnedName(spawned) });
}));

test("async batch and waited single spawn expose complete operation UUIDs", async () => withHarness(async ({ herdr, execute }) => {
  const batch = await execute("herd_spawn", {
    tasks: ["async batch one", "async batch two"], names: ["async-one", "async-two"], persistent: true,
  });
  assert.equal(batch.details.operationIds.length, 2);
  assert.ok(batch.details.operationIds.every((id) => /^[0-9a-f-]{36}$/i.test(id)));
  assert.ok(batch.details.operationIds.every((id) => batch.content[0].text.includes(id)));
  await execute("herd_close", { target: "async-one" });
  await execute("herd_close", { target: "async-two" });

  const waiting = execute("herd_spawn", { task: "waited single", name: "waited-single", persistent: true, wait: true, waitTimeoutMs: 2_000 });
  await waitFor(() => herdr.pending.has("waited-single"));
  herdr.complete("waited-single", "idle", completionRaw());
  const result = await waiting;
  const operationId = result.details.operationIds[0];
  assert.match(operationId, /^[0-9a-f-]{36}$/i);
  assert.match(result.content[0].text, new RegExp(operationId, "i"));
  await execute("herd_close", { target: "waited-single" });
}));

test("blocked completion has a distinct blocked notification", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const result = await execute("herd_spawn", { task: "blocked task", persistent: true });
  const name = spawnedName(result);
  herdr.complete(name, "blocked", "outcome: blocked\nfiles:\n- blocker.md\nchecks: none\nrisks: input needed");
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "blocked");
  assert.equal(readRegistry(cwd)[0].state, "blocked");
  assert.equal(pi.messages.length, 1);
  assert.equal(pi.messages[0].message.customType, "herdmesh_blocked");
  assert.equal(pi.messages[0].message.details.report.outcome, "blocked");
}));

 test("interrupt notifies as interrupted, not completed", async () => withHarness(async ({ herdr, pi, execute }) => {
  const result = await execute("herd_spawn", { task: "interrupt task", persistent: true });
  const name = spawnedName(result);
  await execute("herd_interrupt", { target: name });
  assert.equal(pi.messages.length, 1);
  assert.equal(pi.messages[0].message.customType, "herdmesh_interrupted");
  assert.equal(pi.messages[0].message.details.operation.status, "interrupted");
  assert.notEqual(pi.messages[0].message.customType, "herdmesh_complete");
  assert.equal(herdr.pending.size, 0);
}));

 test("close during an active prompt persists interrupted and suppresses later success", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const result = await execute("herd_spawn", { task: "close pending", persistent: true });
  const name = spawnedName(result);
  const operationId = result.details.operation.operationId;
  const waiting = execute("herd_wait", { operationId, timeoutMs: 2_000 });
  await execute("herd_close", { target: name });
  const terminal = await waiting;
  assert.match(terminal.content[0].text, /interrupted/);
  assert.equal(findResult(cwd, operationId).outcome, "interrupted");
  await waitFor(() => readRegistry(cwd).length === 0);
  herdr.complete(name, "idle", completionRaw());
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pi.messages.length, 0, "the active waiter consumes the close result");
  assert.equal(herdr.pending.size, 0);
}));

 test("session_start recovers a managed worker and reports completion", async () => withHarness(async ({ cwd, pi, herdr }) => {
  const operation = createOperation("spawn", "recovered task");
  const item = {
    id: "recovered-id", name: "recovered-worker", role: "worker", paneId: "recovered-pane",
    parentPaneId: "parent-pane", cwd, task: "recovered task", state: "working", persistent: true, notify: "always",
    createdAt: new Date().toISOString(), activeOperation: operation,
  };
  writeRegistry(cwd, [item]);
  herdr.live.set(item.name, { agent: item.name, name: item.name, pane_id: item.paneId, agent_status: "idle" });
  herdr.output.set(item.name, completionRaw(["recovered.ts"]));
  await pi.emit("session_start", {}, { cwd });
  await waitFor(() => pi.messages.length === 1);
  assert.equal(pi.messages[0].message.customType, "herdmesh_complete");
  assert.equal(readRegistry(cwd)[0].activeOperation.operationId, operation.operationId);
  assert.equal(readRegistry(cwd)[0].state, "idle");
}));

 test("session_start assigns a synthetic operation to legacy active workers", async () => withHarness(async ({ cwd, pi, herdr }) => {
  const item = {
    id: "legacy-id", name: "legacy-worker", role: "worker", paneId: "legacy-pane",
    parentPaneId: "parent-pane", cwd, task: "legacy task", state: "working", persistent: true, notify: "always",
    createdAt: new Date().toISOString(),
  };
  writeRegistry(cwd, [item]);
  herdr.live.set(item.name, { agent: item.name, name: item.name, pane_id: item.paneId, agent_status: "idle" });
  herdr.output.set(item.name, completionRaw(["legacy.ts"]));
  await pi.emit("session_start", {}, { cwd });
  await waitFor(() => pi.messages.length === 1);
  const recovered = readRegistry(cwd)[0];
  assert.match(recovered.activeOperation.operationId, /^[0-9a-f-]{36}$/i);
  assert.equal(recovered.activeOperation.status, "completed");
  assert.equal(pi.messages[0].message.details.operation.operationId, recovered.activeOperation.operationId);
}));

 test("startup failure closes the newly created pane", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  herdr.failStart = true;
  await assert.rejects(() => execute("herd_spawn", { task: "startup failure" }), /fake start failure/);
  assert.equal(readRegistry(cwd).length, 0);
  assert.equal(herdr.closedPanes.length, 1);
  assert.ok(herdr.calls.some(({ args }) => args[0] === "pane" && args[1] === "close"));
  assert.equal(pi.messages.length, 0);
}));

test("post-start registry failure closes the worker and removes startup artifacts", { timeout: 10_000 }, async () => withHarness(async ({ cwd, herdr, execute }) => {
  const lockFile = `${registryPath(cwd)}.lock`;
  herdr.onStart = async () => {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, JSON.stringify({ token: "held", pid: process.pid, createdAt: new Date().toISOString() }));
  };
  try {
    await assert.rejects(() => execute("herd_spawn", { name: "post-start-failure", task: "must clean up" }), /registry is busy/);
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
  assert.equal(readRegistry(cwd).length, 0);
  assert.equal(herdr.live.has("post-start-failure"), false);
  assert.ok(herdr.closedPanes.length >= 1);
  const runtimeFiles = fs.existsSync(path.dirname(lockFile)) ? fs.readdirSync(path.dirname(lockFile)) : [];
  assert.ok(!runtimeFiles.some((file) => file.startsWith("herdmesh-owner-")));
}));

 test("herd_send to a working worker preserves its active operation", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const result = await execute("herd_spawn", { task: "send steering", persistent: true, notify: "always" });
  const name = spawnedName(result);
  const originalId = result.details.operation.operationId;
  const sent = await execute("herd_send", { target: name, message: "steer without replacing turn" });
  assert.equal(sent.details.operation, undefined);
  assert.equal(readRegistry(cwd)[0].activeOperation.operationId, originalId);
  assert.equal(readRegistry(cwd)[0].activeOperation.status, "active");
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => pi.messages.length === 1);
  assert.equal(pi.messages[0].message.details.operation.operationId, originalId);
  assert.equal(readRegistry(cwd)[0].activeOperation.operationId, originalId);
}));

test("working herd_send resumes monitoring after completion during a send reservation", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "completion races steering", persistent: true, notify: "always" });
  const name = spawnedName(spawned);
  const operationId = spawned.details.operation.operationId;
  // Keep the steering prompt in-flight long enough for the original monitor
  // to observe idle and lose its terminal CAS to sendReservation.
  herdr.promptDelayMs = 500;
  const sending = execute("herd_send", { target: name, message: "slow steering" });
  await waitFor(() => readRegistry(cwd)[0]?.sendReservation?.startsWith("send:"));
  herdr.complete(name, "idle", completionRaw(["raced.ts"]));
  await waitFor(() => herdr.calls.some(({ args }) => args[0] === "agent" && args[1] === "read" && args[2] === name));
  // settle's structured-report grace is 5 × 25ms; wait past it while the
  // reservation is still held, making the lost-CAS repro deterministic.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(readRegistry(cwd)[0].activeOperation.status, "active");
  await sending;
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  const settled = readRegistry(cwd)[0];
  assert.equal(settled.state, "idle");
  assert.equal(settled.activeOperation.operationId, operationId);
  assert.equal(settled.sendReservation, undefined);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(pi.messages.length, 1, "restarted monitor must settle exactly once");
}));

test("deferred herd_send monitor restart is cancelled by session shutdown", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "shutdown steering race", persistent: true, notify: "always" });
  const name = spawnedName(spawned);
  herdr.promptDelayMs = 50;
  const sending = execute("herd_send", { target: name, message: "steering before shutdown" });
  await waitFor(() => readRegistry(cwd)[0]?.sendReservation?.startsWith("send:"));
  herdr.complete(name, "idle", completionRaw(["shutdown-race.ts"]));
  // The old monitor may have observed idle but cannot win while the send
  // reservation is held. Let the send release and queue its deferred restart,
  // then shut down before that zero-delay callback runs.
  await sending;
  await pi.emit("session_shutdown");
  const callsAfterShutdown = herdr.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(herdr.calls.length, callsAfterShutdown, "shutdown must prevent deferred monitor reads/lists");
  assert.equal(pi.messages.length, 0, "shutdown must suppress completion notification");
  assert.equal(readRegistry(cwd)[0]?.activeOperation?.status, "active");
}));

test("failed herd_send releases its reservation and resumes completion monitoring", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "failed steering race", persistent: true });
  const name = spawnedName(spawned);
  herdr.promptDelayMs = 500;
  herdr.failPrompt = true;
  const sending = execute("herd_send", { target: name, message: "steering that fails" });
  await waitFor(() => readRegistry(cwd)[0]?.sendReservation?.startsWith("send:"));
  herdr.complete(name, "idle", completionRaw(["failure-race.ts"]));
  await waitFor(() => herdr.calls.some(({ args }) => args[0] === "agent" && args[1] === "read" && args[2] === name));
  await new Promise((resolve) => setTimeout(resolve, 150));
  await assert.rejects(sending, /fake prompt failure/);
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  assert.equal(readRegistry(cwd)[0].sendReservation, undefined);
}));

test("aborted herd_send releases its reservation and resumes completion monitoring", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "aborted steering race", persistent: true });
  const name = spawnedName(spawned);
  herdr.promptDelayMs = 500;
  const controller = new AbortController();
  const sending = execute("herd_send", { target: name, message: "steering that aborts" }, controller.signal);
  await waitFor(() => readRegistry(cwd)[0]?.sendReservation?.startsWith("send:"));
  herdr.complete(name, "idle", completionRaw(["abort-race.ts"]));
  await waitFor(() => herdr.calls.some(({ args }) => args[0] === "agent" && args[1] === "read" && args[2] === name));
  await new Promise((resolve) => setTimeout(resolve, 150));
  controller.abort();
  await assert.rejects(sending, /Operation aborted/);
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  assert.equal(readRegistry(cwd)[0].sendReservation, undefined);
}));

test("working herd_send reserves its generation against interrupt and close", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "send reservation race", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.promptDelayMs = 80;
  const firstSend = execute("herd_send", { target: name, message: "delayed steering" });
  await waitFor(() => readRegistry(cwd)[0]?.sendReservation?.startsWith("send:"));
  assert.equal(readRegistry(cwd)[0].activeOperation.operationId, spawned.details.operation.operationId);
  await assert.rejects(() => execute("herd_interrupt", { target: name }), /active operation|changed generation/);
  await firstSend;
  assert.equal(readRegistry(cwd)[0].sendReservation, undefined);

  const secondSend = execute("herd_send", { target: name, message: "delayed steering again" });
  await waitFor(() => readRegistry(cwd)[0]?.sendReservation?.startsWith("send:"));
  await assert.rejects(() => execute("herd_close", { target: name }), /changed generation|closing/);
  await secondSend;
  assert.equal(readRegistry(cwd)[0].activeOperation.status, "active");
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  await execute("herd_close", { target: name });
}));

test("herd_send to an idle managed worker exposes its operationId", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "initial send turn", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.state === "idle");
  const sent = await execute("herd_send", { target: name, message: "new async send" });
  assert.match(sent.content[0].text, /operationId [0-9a-f-]{36}/i);
  assert.equal(sent.details.operation.kind, "send");
  assert.equal(readRegistry(cwd)[0].activeOperation.operationId, sent.details.operation.operationId);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  await execute("herd_close", { target: name });
}));

test("waited resume is correlated and returns only the new turn", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "initial turn", persistent: true });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw(["initial.ts"]));
  await waitFor(() => readRegistry(cwd)[0]?.state === "idle");

  const resumedPromise = execute("herd_resume", { target: name, task: "a long follow-up that may wrap", wait: true, timeoutMs: 2_000 });
  await waitFor(() => herdr.pending.has(name));
  const promptCalls = herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "prompt" && args[2] === name);
  const wireTask = promptCalls.at(-1).args[3];
  const marker = wireTask.match(/\[HERDMESH_OPERATION:[0-9a-f-]{36}\]/i)?.[0];
  assert.ok(marker);
  herdr.complete(name, "idle", `OLD TURN THAT MUST NOT LEAK\n${marker}\nNEW TURN ONLY`);

  const resumed = await resumedPromise;
  assert.match(resumed.content[0].text, /Summary: NEW TURN ONLY/);
  assert.match(resumed.content[0].text, /operationId|resume/);
  assert.equal(resumed.details.operation.kind, "resume");
  assert.equal(readRegistry(cwd)[0].activeOperation.operationId, resumed.details.operation.operationId);
  assert.equal(readResults(cwd).at(-1).operationId, resumed.details.operation.operationId);
  assert.equal(pi.messages.length, 0, "ordinary successful resume is quiet under the blockers-only default");
  const readCall = herdr.calls.findLast(({ args }) => args[0] === "agent" && args[1] === "read");
  assert.ok(readCall.args.includes("recent-unwrapped"));
}));

test("herd_result requires an explicit query", async () => withHarness(async ({ execute }) => {
  await assert.rejects(() => execute("herd_result", {}), /operationId or target/);
}));

test("herd_wait suppresses follow-up and returns stored result", async () => withHarness(async ({ herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "wait suppression", persistent: true });
  const waiting = execute("herd_wait", { target: spawnedName(spawned), timeoutMs: 2_000 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  const waited = await waiting;
  assert.equal(waited.details.operation.operationId, spawned.details.operation.operationId);
  assert.match(waited.content[0].text, /Completed 1\/1/);
  assert.match(waited.content[0].text, /files 1 · checks 1 · risks 0/);
  assert.ok(!waited.content[0].text.includes("fake test"));
  assert.equal(pi.messages.length, 0);
}));

test("herd_result survives ephemeral cleanup with compact and full output", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "result cleanup" });
  assert.match(spawned.content[0].text, new RegExp(`started · ${spawned.details.operation.operationId}$`, "i"));
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readResults(cwd).length === 1);
  assert.equal(readRegistry(cwd).length, 0);
  const compact = await execute("herd_result", { operationId: spawned.details.operation.operationId });
  assert.equal(compact.details.action, "result");
  assert.match(compact.content[0].text, new RegExp(`${spawnedName(spawned)}: completed · spawn [0-9a-f-]{36} · files 1 · checks 1 · risks 0`, "i"));
  assert.ok(!compact.content[0].text.includes("fake test"));
  const full = await execute("herd_result", { operationId: spawned.details.operation.operationId, full: true });
  assert.equal(JSON.parse(full.content[0].text).report.raw, completionRaw());
}));

test("report projections mark omitted file/check/risk items and retain durable access", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "five item report", persistent: true, notify: "always" });
  const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
  const checks = ["check-a", "check-b", "check-c", "check-d", "check-e"];
  const risks = ["risk-a", "risk-b", "risk-c", "risk-d", "risk-e", "risk-f", "risk-g"];
  herdr.complete(spawnedName(spawned), "idle", JSON.stringify({ outcome: "completed", files, checks, risks }));
  await waitFor(() => readResults(cwd).length === 1 && pi.messages.length === 1);
  const operationId = spawned.details.operation.operationId;
  const compact = await execute("herd_result", { operationId });
  for (const field of ["files", "checks", "risks"]) {
    assert.match(compact.content[0].text, new RegExp(`${field} [5-9] \\(total=[5-9] displayed=4 omitted=`));
  }
  for (const field of ["files", "checks", "risks"]) {
    assert.match(compact.details.report[field].at(-1), new RegExp(`report\\.${field} displayed=4 total=[5-9] omitted=`));
  }
  const full = await execute("herd_result", { operationId, full: true });
  const fullBody = JSON.parse(full.content[0].text);
  for (const field of ["files", "checks", "risks"]) assert.match(fullBody.report[field].at(-1), /omitted=/);
  const peek = await execute("herd_peek", { target: operationId, includeResult: true });
  const peekBody = JSON.parse(peek.content[0].text);
  for (const field of ["files", "checks", "risks"]) assert.match(peekBody.result.report[field].at(-1), /omitted=/);
  const page = await execute("herd_result", { operationId, field: "report.files", limitBytes: 1024 });
  assert.deepEqual(JSON.parse(JSON.parse(page.content[0].text).value), files);
  assert.ok(Buffer.byteLength(JSON.stringify({ content: compact.content, details: compact.details }), "utf8") <= 16 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(full), "utf8") <= 16 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(peek), "utf8") <= 16 * 1024);

  const waiting = execute("herd_spawn", { name: "wait-marker", task: "wait five item report", persistent: true, wait: true, waitTimeoutMs: 2_000 });
  await waitFor(() => herdr.pending.has("wait-marker"));
  herdr.complete("wait-marker", "idle", JSON.stringify({ outcome: "completed", files, checks, risks }));
  const waited = await waiting;
  assert.match(waited.content[0].text, /checks 5 .*displayed=4 .*omitted=/);
  assert.match(waited.details.report.checks.at(-1), /displayed=4 .*omitted=/);
  assert.equal(pi.messages.length, 1, "wait suppresses duplicate notification");
}));

test("large list and multibyte peek stay within content/details bounds", async () => withHarness(async ({ herdr, execute }) => {
  const roster = Array.from({ length: 120 }, (_, index) => ({ name: `worker-${index}`, agent: `worker-${index}`, pane_id: `pane-${index}`, agent_status: "working", unknown: "😀".repeat(20_000) }));
  herdr.live = new Map(roster.map((entry) => [entry.name, entry]));
  const listed = await execute("herd_list", {});
  assert.ok(Buffer.byteLength(listed.content[0].text, "utf8") <= 10 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(listed.details), "utf8") <= 16 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify({ content: listed.content, details: listed.details }), "utf8") <= 16 * 1024);
  assert.equal(JSON.stringify(listed.details).includes("unknown"), false, "unknown live fields are not model-visible");
  herdr.output.set("worker-0", "尾部😀".repeat(20_000));
  const peek = await execute("herd_peek", { target: "worker-0", lines: 100, includeTail: true });
  assert.ok(Buffer.byteLength(peek.content[0].text, "utf8") <= 10 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(peek.details), "utf8") <= 16 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify({ content: peek.content, details: peek.details }), "utf8") <= 16 * 1024);
}));

test("mixed wait target and operationId resolve to one canonical result", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { name: "mixed-wait", task: "mixed wait", persistent: true, notify: "never" });
  const operationId = spawned.details.operation.operationId;
  const waiting = execute("herd_wait", { operationId, target: "mixed-wait", timeoutMs: 2_000 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  herdr.complete("mixed-wait", "idle", completionRaw(["mixed.ts"]));
  const result = await waiting;
  assert.match(result.content[0].text, /Completed 1\/1/);
  assert.deepEqual(result.details.operationIds, [operationId]);
  assert.equal(readResults(cwd).length, 1);
  await execute("herd_close", { target: "mixed-wait" });
}));

test("herd_result aggregates operationIds and targets in stable deduplicated order", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const first = await execute("herd_spawn", { name: "aggregate-one", task: "aggregate one", persistent: true, notify: "never" });
  const second = await execute("herd_spawn", { name: "aggregate-two", task: "aggregate two", persistent: true, notify: "never" });
  const firstId = first.details.operation.operationId;
  const secondId = second.details.operation.operationId;
  herdr.complete("aggregate-one", "idle", completionRaw(["one.ts"]));
  herdr.complete("aggregate-two", "idle", completionRaw(["two.ts"]));
  await waitFor(() => readResults(cwd).length === 2);

  const aggregate = await execute("herd_result", {
    operationIds: [firstId, secondId], targets: ["aggregate-one", "aggregate-two", "aggregate-one"],
  });
  assert.deepEqual(aggregate.details.operationIds, [firstId, secondId]);
  assert.match(aggregate.content[0].text, new RegExp(`\\n0: ${firstId}\\n`, "u"));
  assert.match(aggregate.content[0].text, new RegExp(`\\n1: ${secondId}\\n`, "u"));
  assert.ok(Buffer.byteLength(JSON.stringify({ content: aggregate.content, details: aggregate.details }), "utf8") <= 16 * 1024);

  const full = await execute("herd_result", { operationIds: [firstId, secondId], full: true });
  const fullBody = JSON.parse(full.content[0].text);
  assert.equal(fullBody.results.length, 2);
  assert.equal(fullBody.results[0].operationId, firstId);
  assert.equal(fullBody.results[1].operationId, secondId);
  await execute("herd_close", { target: "aggregate-one" });
  await execute("herd_close", { target: "aggregate-two" });
}));

test("herd_peek is metadata-only by default and includes tail/result on request", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "peek live", persistent: true });
  const before = JSON.stringify(readRegistry(cwd));
  herdr.output.set(spawnedName(spawned), "live output\\nsecond line");
  const readCount = () => herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "read" && args[2] === spawnedName(spawned)).length;
  const metadata = await execute("herd_peek", { target: spawnedName(spawned), lines: 2 });
  const body = JSON.parse(metadata.content[0].text);
  assert.equal(body.live.name, spawnedName(spawned));
  assert.equal(body.tail, undefined);
  assert.equal(body.result, undefined);
  assert.equal(readCount(), 0);
  assert.equal(JSON.stringify(readRegistry(cwd)), before);
  const withTail = await execute("herd_peek", { target: spawnedName(spawned), lines: 2, includeTail: true });
  assert.match(JSON.parse(withTail.content[0].text).tail, /second line/);
  assert.equal(readCount(), 1);
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readResults(cwd).length === 1);
  const readsAfterCompletion = readCount();
  const withResult = await execute("herd_peek", { target: spawned.details.operation.operationId, includeResult: true });
  const resultBody = JSON.parse(withResult.content[0].text);
  assert.equal(resultBody.result.operationId, spawned.details.operation.operationId);
  assert.equal(resultBody.tail, undefined);
  assert.equal(readCount(), readsAfterCompletion, "includeResult must not read live output");
}));

test("herd_peek does not attach a historical name result to a reused worker generation", async () => withHarness(async ({ cwd, execute }) => {
  const spawned = await execute("herd_spawn", { name: "reused-worker", task: "current generation", persistent: true });
  const historical = createOperation("spawn", "historical generation");
  historical.status = "completed";
  historical.completedAt = new Date().toISOString();
  commitResult(cwd, {
    operationId: historical.operationId,
    agentId: spawned.details.agent.id,
    agentName: "reused-worker",
    paneId: spawned.details.agent.paneId,
    operation: historical,
    outcome: "completed",
    report: parseCompletionReport(completionRaw(["historical.ts"])),
    completedAt: historical.completedAt,
  });
  const byName = await execute("herd_peek", { target: "reused-worker", includeResult: true });
  const nameBody = JSON.parse(byName.content[0].text);
  assert.equal(nameBody.operation.operationId, spawned.details.operation.operationId);
  assert.equal(nameBody.result, undefined);
  const exact = await execute("herd_peek", { target: historical.operationId, includeResult: true });
  assert.equal(JSON.parse(exact.content[0].text).result.operationId, historical.operationId);
  await execute("herd_close", { target: "reused-worker" });
}));

test("herd_peek correlates terminal name results to the current generation", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { name: "terminal-reused", task: "current terminal", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw(["current.ts"]));
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  const historical = createOperation("spawn", "prior terminal generation");
  historical.status = "completed";
  historical.completedAt = new Date(Date.now() + 1_000).toISOString();
  commitResult(cwd, {
    operationId: historical.operationId,
    agentId: spawned.details.agent.id,
    agentName: name,
    paneId: spawned.details.agent.paneId,
    operation: historical,
    outcome: "completed",
    report: parseCompletionReport(completionRaw(["historical.ts"])),
    completedAt: historical.completedAt,
  });
  const byName = await execute("herd_peek", { target: name, includeResult: true });
  const nameBody = JSON.parse(byName.content[0].text);
  assert.equal(nameBody.operation.operationId, spawned.details.operation.operationId);
  assert.equal(nameBody.result, undefined);
  const exact = await execute("herd_peek", { target: historical.operationId, includeResult: true });
  assert.equal(JSON.parse(exact.content[0].text).result.operationId, historical.operationId);
  await execute("herd_close", { target: name });
}));

test("herd_peek returns result-only data after ephemeral cleanup", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "peek result only" });
  const operationId = spawned.details.operation.operationId;
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readResults(cwd).length === 1 && readRegistry(cwd).length === 0);
  const peek = await execute("herd_peek", { target: operationId, includeResult: true });
  const body = JSON.parse(peek.content[0].text);
  assert.equal(body.live, undefined);
  assert.equal(body.result.operationId, operationId);
  assert.equal(body.tail, undefined);
}));

test("wait timeout leaves worker active", async () => withHarness(async ({ execute }) => {
  const spawned = await execute("herd_spawn", { task: "wait timeout", persistent: true });
  await assert.rejects(() => execute("herd_wait", { target: spawnedName(spawned), timeoutMs: 100 }), /timed out/);
  assert.equal(readRegistry(spawned.details.agent.cwd)[0].activeOperation.status, "active");
}));

test("herd_wait removes abort listeners after every polling delay", async () => withHarness(async ({ execute }) => {
  const listeners = new Set();
  let maxListeners = 0;
  const signal = {
    aborted: false,
    addEventListener(_type, listener) { listeners.add(listener); maxListeners = Math.max(maxListeners, listeners.size); },
    removeEventListener(_type, listener) { listeners.delete(listener); },
  };
  await assert.rejects(() => execute("herd_wait", { operationId: "missing-operation", timeoutMs: 600 }, signal), /Wait timed out/);
  assert.equal(listeners.size, 0);
  assert.equal(maxListeners, 1);
}));

test("worker timeout persists failure and cleans an ephemeral worker", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "worker timeout", timeoutMs: 1_000 });
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readResults(cwd)[0]?.outcome === "failed" && readRegistry(cwd).length === 0);
  assert.equal(readResults(cwd)[0].report.raw, "Worker operation timeout");
  assert.ok(herdr.closedPanes.includes(spawned.details.agent.paneId));
}));

test("completion before deadline that settles after it is failed", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "late settlement", timeoutMs: 1_000 });
  herdr.readDelayMs = 250;
  await new Promise((resolve) => setTimeout(resolve, 850));
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readResults(cwd)[0]?.outcome === "failed" && readRegistry(cwd).length === 0);
  assert.equal(readResults(cwd)[0].report.raw, "Worker operation timeout");
  assert.equal(pi.messages[0].message.customType, "herdmesh_failed");
}));

test("interrupt persists an interrupted result", async () => withHarness(async ({ cwd, execute }) => {
  const spawned = await execute("herd_spawn", { task: "interrupt result", persistent: true });
  await execute("herd_interrupt", { target: spawnedName(spawned) });
  assert.equal(readResults(cwd)[0].outcome, "interrupted");
}));

test("ephemeral interrupt persists before closing pane and removing its row", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "ephemeral interrupt cleanup" });
  const name = spawnedName(spawned);
  await execute("herd_interrupt", { target: name });
  assert.equal(findResult(cwd, spawned.details.operation.operationId)?.outcome, "interrupted");
  assert.equal(readRegistry(cwd).length, 0);
  assert.ok(herdr.closedPanes.includes(spawned.details.agent.paneId));
  assert.equal(herdr.live.has(name), false);
}));

test("ephemeral blocked resume uses its terminal generation after idle normalization", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "blocked idle normalization", notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "blocked", "outcome: blocked\\nfiles:\\n- blocker.md\\nchecks: none\\nrisks: input needed");
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "blocked");
  const blocked = readRegistry(cwd)[0];
  writeRegistry(cwd, [{ ...blocked, state: "idle" }]);
  const resumedPromise = execute("herd_resume", { target: name, task: "recover normalized blocker", wait: true, timeoutMs: 2_000 });
  await waitFor(() => herdr.pending.has(name));
  herdr.complete(name, "idle", completionRaw(["normalized-resume.ts"]));
  const resumed = await resumedPromise;
  assert.equal(resumed.details.report.files[0], "normalized-resume.ts");
  await waitFor(() => readRegistry(cwd).length === 0);
}));

test("ephemeral worker remains resumable while blocked", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "blocked then resume", notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "blocked", "outcome: blocked\nfiles:\n- blocker.md\nchecks: none\nrisks: input needed");
  await waitFor(() => readRegistry(cwd)[0]?.state === "blocked");
  const resumedPromise = execute("herd_resume", { target: name, task: "recover blocked worker", wait: true, timeoutMs: 2_000 });
  await waitFor(() => herdr.pending.has(name));
  herdr.complete(name, "idle", completionRaw(["resumed-after-block.ts"]));
  const resumed = await resumedPromise;
  assert.equal(resumed.details.operation.kind, "resume");
  assert.equal(resumed.details.report.files[0], "resumed-after-block.ts");
  await waitFor(() => readRegistry(cwd).length === 0);
}));

test("persistent worker resumes after interrupt while its pane remains live", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "interrupt then resume", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  await execute("herd_interrupt", { target: name });
  assert.equal(readRegistry(cwd)[0].state, "interrupted");
  // Herdr reports the pane idle after ESC; the pane itself remains live.
  herdr.live.get(name).agent_status = "idle";
  const resumedPromise = execute("herd_resume", { target: name, task: "recover after interrupt", wait: true, timeoutMs: 2_000 });
  await waitFor(() => herdr.pending.has(name));
  herdr.complete(name, "idle", completionRaw(["resumed-after-interrupt.ts"]));
  const resumed = await resumedPromise;
  assert.equal(resumed.details.operation.kind, "resume");
  assert.equal(resumed.details.report.files[0], "resumed-after-interrupt.ts");
  assert.equal(readRegistry(cwd)[0].state, "idle");
  assert.equal(readRegistry(cwd)[0].activeOperation.status, "completed");
  assert.equal(herdr.live.has(name), true);
  await execute("herd_close", { target: name });
}));

test("close reserves an idle generation before awaited pane teardown", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "close generation race", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  herdr.sendKeysDelayMs = 100;
  const closing = execute("herd_close", { target: name });
  await waitFor(() => herdr.calls.some(({ args }) => args[0] === "agent" && args[1] === "send-keys"));
  await assert.rejects(() => execute("herd_resume", { target: name, task: "must not replace closing generation" }), /changed generation/);
  await assert.rejects(() => execute("herd_send", { target: name, message: "must not steer closing generation" }), /changed generation/);
  await closing;
  assert.equal(readRegistry(cwd).length, 0);
}));

test("close removes persistent fork session and owner artifacts", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const paneId = "fork-artifact-pane";
  const sessionFile = path.join(cwd, "fork-session.json");
  const ownerFile = path.join(cwd, "owner.json");
  fs.writeFileSync(sessionFile, "session");
  fs.writeFileSync(ownerFile, "owner");
  const operation = createOperation("spawn", "persistent fork cleanup");
  writeRegistry(cwd, [{
    id: "fork-artifact-id", name: "fork-artifact-worker", role: "worker", paneId,
    cwd, state: "idle", persistent: true, createdAt: new Date().toISOString(),
    activeOperation: { ...operation, status: "completed" }, sessionFile, ownerFile,
  }]);
  herdr.live.set("fork-artifact-worker", { agent: "fork-artifact-worker", name: "fork-artifact-worker", pane_id: paneId, agent_status: "idle" });
  await execute("herd_close", { target: "fork-artifact-worker" });
  assert.equal(fs.existsSync(sessionFile), false);
  assert.equal(fs.existsSync(ownerFile), false);
  assert.equal(readRegistry(cwd).length, 0);
}));

test("persistent worker resumes after timeout failure while its pane remains live", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "timeout then resume", persistent: true, notify: "never", timeoutMs: 1_000 });
  const name = spawnedName(spawned);
  // Complete only after the operation deadline so the terminal outcome is failed.
  await new Promise((resolve) => setTimeout(resolve, 1_050));
  herdr.complete(name, "idle", completionRaw(["late.ts"]));
  await waitFor(() => readRegistry(cwd)[0]?.state === "failed");
  assert.equal(readResults(cwd)[0].outcome, "failed");
  assert.equal(herdr.live.has(name), true);
  const resumedPromise = execute("herd_resume", { target: name, task: "recover after timeout", wait: true, timeoutMs: 2_000 });
  await waitFor(() => herdr.pending.has(name));
  herdr.complete(name, "idle", completionRaw(["resumed-after-timeout.ts"]));
  const resumed = await resumedPromise;
  assert.equal(resumed.details.operation.kind, "resume");
  assert.equal(resumed.details.report.files[0], "resumed-after-timeout.ts");
  assert.equal(readRegistry(cwd)[0].state, "idle");
  await execute("herd_close", { target: name });
}));

test("reload flushes owned pending result once", async () => withHarness(async ({ cwd, pi }) => {
  const operation = { ...createOperation("spawn", "reload"), status: "completed", completedAt: new Date().toISOString() };
  const report = { outcome: "completed", files: [], checks: [], risks: [], raw: "reload" };
  commitResult(cwd, { operationId: operation.operationId, agentId: "a", agentName: "worker", paneId: "p", parentPaneId: "parent-pane", operation, outcome: "completed", report });
  await pi.emit("session_start", {}, { cwd });
  await waitFor(() => pi.messages.length === 1);
  await pi.emit("session_start", {}, { cwd });
  assert.equal(pi.messages.length, 1);
}));

test("alternate cwd keeps parent-owned registry and result store", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const workerCwd = path.join(cwd, "worker");
  fs.mkdirSync(workerCwd);
  const spawned = await execute("herd_spawn", { task: "alternate cwd", cwd: workerCwd, persistent: true });
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  assert.equal(readRegistry(workerCwd).length, 0);
  const waited = await execute("herd_wait", { target: spawnedName(spawned) });
  assert.equal(waited.details.operation.operationId, spawned.details.operation.operationId);
  const result = await execute("herd_result", { operationId: spawned.details.operation.operationId, full: true });
  assert.match(result.content[0].text, new RegExp(spawned.details.operation.operationId));
  await execute("herd_close", { target: spawnedName(spawned) });
  assert.equal(readRegistry(cwd).length, 0);
}));

test("notification failure leaves pending and reload retries with agent snapshot", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "notification retry", persistent: true, notify: "always" });
  const original = pi.sendMessage.bind(pi);
  pi.sendMessage = () => { throw new Error("send failed"); };
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readResults(cwd)[0]?.delivery === "pending");
  pi.sendMessage = original;
  await pi.emit("session_start", {}, { cwd });
  await waitFor(() => pi.messages.length === 1);
  const stored = readResults(cwd)[0];
  assert.equal(pi.messages[0].message.content, formatCompletionMessage(stored.agentName, stored.outcome, stored.operation, stored.report));
  await pi.emit("session_start", {}, { cwd });
  assert.equal(pi.messages.length, 1);
}));

test("fallback report limits are UTF-8 byte bounded without splitting emoji", () => {
  const emoji = "😀";
  const report = parseCompletionReport({
    outcome: "completed",
    files: [emoji.repeat(2000)], checks: [emoji.repeat(2000)], risks: [emoji.repeat(2000)],
  });
  assert.ok(Buffer.byteLength(report.raw, "utf8") <= 32 * 1024);
  for (const item of [...report.files, ...report.checks, ...report.risks]) {
    assert.ok(Buffer.byteLength(item, "utf8") <= 512);
    assert.doesNotMatch(item, /�/u);
  }
  assert.ok(Buffer.byteLength(report.files[0], "utf8") <= 512);
});

test("completion formatter is compact and bounded", () => {
  const report = { outcome: "failed", raw: `Summary line\n${"RAW_SENTINEL ".repeat(600)}`, files: ["a".repeat(300), "b", "c", "d"], checks: ["check"], risks: ["risk"] };
  const content = formatCompletionMessage("worker", "failed", { kind: "spawn", operationId: "123456789abcdef" }, report);
  assert.ok(content.length <= 1200);
  assert.match(content, /worker=worker status=failed kind=spawn opId=123456789abcdef/);
  assert.match(content, /Summary: Summary line/);
  assert.match(content, /Report: files=4 checks=1 risks=1/);
  assert.equal(content.match(/Files:/g)?.length ?? 0, 0);
  assert.ok(!content.includes("RAW_SENTINEL"));
  assert.ok(!content.includes("a".repeat(157)), "notification content must not duplicate report item details");
});

test("tool descriptions and prompt guideline stay within context budget", async () => withHarness(async ({ pi }) => {
  const tools = [...pi.tools.values()].filter((tool) => tool.name.startsWith("herd_"));
  assert.equal(tools.length, 13);
  assert.ok(tools.some((tool) => tool.name === "herd_report"));
  assert.ok(tools.every((tool) => typeof tool.description === "string" && tool.description.length > 0));
  assert.ok(tools.reduce((sum, tool) => sum + tool.description.length, 0) <= 1000);
  const guided = tools.filter((tool) => tool.promptGuidelines);
  assert.equal(guided.length, 1);
  assert.deepEqual(guided[0].promptGuidelines, [
    "Use herd_wait to block for completion, herd_result for stored output, herd_peek for live diagnostics, and herd_send only to steer active work.",
    "When workers must converse with each other, give them stable names and instruct them to use intercom directly; do not relay routine peer messages through herd_resume.",
  ]);
}));

test("parent lazily activates optional Herdmesh controls", async () => withHarness(async ({ pi, execute }) => {
  assert.ok(pi.getActiveTools().includes("herd_spawn"));
  assert.ok(pi.getActiveTools().includes("herd_manage"));
  assert.ok(!pi.getActiveTools().includes("herd_peek"));
  assert.ok(!pi.getActiveTools().includes("herd_report"));
  await execute("herd_manage", { tools: ["herd_peek", "herd_close", "herd_diagnostics"] });
  assert.ok(pi.getActiveTools().includes("herd_peek"));
  assert.ok(pi.getActiveTools().includes("herd_close"));
  assert.ok(pi.getActiveTools().includes("herd_diagnostics"));
  const diagnostics = await execute("herd_diagnostics", { format: "json" });
  const diagnosticText = diagnostics.content?.[0]?.text ?? "";
  assert.ok(Buffer.byteLength(diagnosticText, "utf8") <= 16 * 1024);
  assert.ok(!diagnosticText.includes("task"));
}));

test("worker startup pointer closes the pre-registry toolset race", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const workerCwd = path.join(cwd, "startup-worker");
  fs.mkdirSync(workerCwd);
  const parentPane = process.env.HERDR_PANE_ID;
  let startupTools;
  herdr.onStart = async (_name, paneId) => {
    pi.activeTools = [...pi.tools.keys()];
    process.env.HERDR_PANE_ID = paneId;
    try { await pi.emit("session_start", {}, { cwd: workerCwd }); startupTools = pi.getActiveTools(); }
    finally { process.env.HERDR_PANE_ID = parentPane; }
  };
  const spawned = await execute("herd_spawn", { name: "startup-child", task: "child task", cwd: workerCwd, persistent: true });
  assert.ok(startupTools.includes("herd_report"));
  assert.ok(startupTools.includes("herd_send"));
  assert.ok(!startupTools.includes("herd_spawn"));
  await execute("herd_close", { target: spawnedName(spawned) });
}));

test("alternate-cwd worker toolset uses owner pointer and removes orchestration", async () => withHarness(async ({ cwd, pi, execute }) => {
  const workerCwd = path.join(cwd, "nested-worker");
  fs.mkdirSync(workerCwd);
  const spawned = await execute("herd_spawn", { name: "nested-child", task: "child task", cwd: workerCwd, persistent: true });
  const parentPane = process.env.HERDR_PANE_ID;
  pi.activeTools = [...pi.tools.keys()];
  process.env.HERDR_PANE_ID = spawned.details.agent.paneId;
  try { await pi.emit("session_start", {}, { cwd: workerCwd }); }
  finally { process.env.HERDR_PANE_ID = parentPane; }
  assert.ok(pi.getActiveTools().includes("herd_report"));
  assert.ok(pi.getActiveTools().includes("herd_send"));
  assert.ok(!pi.getActiveTools().includes("herd_spawn"));
  assert.ok(!pi.getActiveTools().includes("herd_close"));
  await execute("herd_close", { target: "nested-child" });
}));

test("model-visible full result remains UTF-8 bounded while emoji report is pageable", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "emoji report", persistent: true, notify: "never" });
  const raw = "😀".repeat(20_000);
  herdr.complete(spawnedName(spawned), "idle", raw);
  await waitFor(() => readResults(cwd).length === 1);
  const full = await execute("herd_result", { operationId: spawned.details.operation.operationId, full: true });
  assert.ok(Buffer.byteLength(full.content[0].text, "utf8") <= 10 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(full), "utf8") < 16 * 1024);
  const fullBody = JSON.parse(full.content[0].text);
  assert.match(fullBody.report.raw, /😀/u);
  assert.equal(fullBody.report.raw.includes("�"), false);
  let offset = 0;
  let recovered = "";
  for (;;) {
    const page = await execute("herd_result", { operationId: spawned.details.operation.operationId, field: "report.raw", offset, limitBytes: 1024 });
    const body = JSON.parse(page.content[0].text);
    recovered += body.value;
    if (body.nextOffset === undefined) break;
    offset = body.nextOffset;
  }
  assert.ok(recovered.startsWith(raw.slice(0, 8191)));
  assert.match(recovered, /report truncated/);
}));

test("aggregate full result remains valid JSON when its emoji projection is bounded", async () => withHarness(async ({ cwd, execute }) => {
  const operationIds = [];
  for (let index = 0; index < 32; index++) {
    const operation = createOperation("spawn", `aggregate emoji ${index}`);
    operation.status = "completed";
    operation.completedAt = new Date().toISOString();
    const report = parseCompletionReport("😀".repeat(20_000));
    commitResult(cwd, {
      operationId: operation.operationId,
      agentId: `agent-${index}`,
      agentName: `aggregate-emoji-${index}`,
      paneId: `pane-${index}`,
      operation,
      outcome: "completed",
      report,
      completedAt: operation.completedAt,
      delivery: "wait-suppressed",
    });
    operationIds.push(operation.operationId);
  }
  const retainedIds = readResults(cwd).map((result) => result.operationId);
  assert.ok(retainedIds.length >= 31);
  const full = await execute("herd_result", { operationIds: retainedIds, full: true });
  assert.ok(Buffer.byteLength(full.content[0].text, "utf8") <= 10 * 1024);
  const body = JSON.parse(full.content[0].text);
  assert.equal(body.truncated, true);
  assert.match(body.preview, /😀/u);
  assert.equal(body.preview.includes("�"), false);
}));

test("herd_result rejects ambiguous selector and pagination combinations", async () => withHarness(async ({ execute }) => {
  await assert.rejects(() => execute("herd_result", { operationId: "one", target: "two" }), /only one singular selector/);
  await assert.rejects(() => execute("herd_result", { operationId: "one", operationIds: ["two"] }), /Do not combine singular selectors/);
  await assert.rejects(() => execute("herd_result", { operationId: "one", full: true, field: "record" }), /full and field are mutually exclusive/);
  await assert.rejects(() => execute("herd_result", { operationId: "one", offset: 0 }), /offset and limitBytes require field/);
}));

test("long completion stays compact while herd_result retains raw", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "long report", persistent: true, notify: "always" });
  const raw = `first line\n${"RAW_SENTINEL ".repeat(600)}`;
  herdr.complete(spawnedName(spawned), "idle", raw);
  await waitFor(() => pi.messages.length === 1);
  assert.ok(pi.messages[0].message.content.length <= 1200);
  assert.ok(!pi.messages[0].message.content.includes("RAW_SENTINEL"));
  const stored = await execute("herd_result", { operationId: spawned.details.operation.operationId, full: true });
  assert.ok(Buffer.byteLength(stored.content[0].text, "utf8") <= 10 * 1024);
  let offset = 0;
  let recovered = "";
  while (true) {
    const page = await execute("herd_result", { operationId: spawned.details.operation.operationId, field: "report.raw", offset, limitBytes: 1024 });
    const body = JSON.parse(page.content[0].text);
    recovered += body.value;
    if (body.nextOffset === undefined) break;
    offset = body.nextOffset;
  }
  assert.equal(recovered.trimEnd(), raw.trimEnd());
}));

test("explicit worker names collide instead of being silently suffixed", async () => withHarness(async ({ execute }) => {
  const first = await execute("herd_spawn", { name: "same-worker", task: "first", persistent: true });
  await assert.rejects(() => execute("herd_spawn", { name: "same-worker", task: "second" }), /Explicit worker name 'same-worker' is already in use/);
  assert.equal(first.details.agent.name, "same-worker");
}));

test("duplicate explicit names in one batch collide before startup", async () => withHarness(async ({ herdr, execute }) => {
  await assert.rejects(() => execute("herd_spawn", {
    workers: [{ name: "batch-collision", task: "first" }, { name: "batch-collision", task: "second" }],
  }), /Explicit worker name 'batch-collision' is already in use/);
  assert.equal(herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "start").length, 0);
}));

test("128-worker batch always returns complete indexed operation IDs within the UTF-8 budget", { timeout: 30_000 }, async () => withHarness(async ({ herdr, execute }) => {
  const names = Array.from({ length: 128 }, (_, index) => `${String(index).padStart(4, "0")}-${"n".repeat(59)}`);
  const tasks = names.map((_, index) => `batch task ${index}`);
  const assertBatchOutput = (result) => {
    const text = result.content[0].text;
    assert.ok(Buffer.byteLength(text, "utf8") <= 10 * 1024);
    assert.equal(result.details.operationIds.length, 128);
    assert.ok(result.details.operationIds.every((id) => /^[0-9a-f-]{36}$/iu.test(id)));
    assert.ok(result.details.operationIds.every((id) => text.includes(id)), "every complete UUID must be model-visible");
    assert.match(text, /operationIds \(index: uuid\):/u);
    for (const [index, id] of result.details.operationIds.entries()) assert.match(text, new RegExp(`\\n${index}: ${id}\\n?`, "u"));
  };

  const started = await execute("herd_spawn", { tasks, names, persistent: true });
  assertBatchOutput(started);
  for (const name of names) herdr.complete(name.slice(0, 28), "idle", completionRaw());
  await waitFor(() => herdr.pending.size === 0, 10_000);

  const waitedNames = names.map((_, index) => `w-${String(index).padStart(4, "0")}-${"m".repeat(57)}`);
  const waiting = execute("herd_spawn", { tasks, names: waitedNames, persistent: true, wait: true, waitTimeoutMs: 120_000 });
  await waitFor(() => herdr.pending.size === 128, 10_000);
  for (const name of waitedNames) herdr.complete(name.slice(0, 28), "idle", completionRaw());
  assertBatchOutput(await waiting);
}));

test("batch startup is concurrent and waits in a second phase", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  herdr.startDelayMs = 30;
  const waiting = execute("herd_spawn", {
    tasks: ["batch one", "batch two"], names: ["batch-one", "batch-two"], persistent: true,
    maxConcurrency: 2, wait: true, waitTimeoutMs: 2_000,
  });
  await waitFor(() => herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "start").length === 2);
  assert.equal(herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "prompt").length, 0, "prompts launch after every startup settles");
  assert.ok(herdr.maxActiveStarts >= 2, "startup calls overlap");
  await waitFor(() => herdr.pending.size === 2);
  herdr.complete("batch-one", "idle", completionRaw(["one.ts"]));
  herdr.complete("batch-two", "idle", completionRaw(["two.ts"]));
  const result = await waiting;
  const operationIds = result.details.operationIds;
  assert.equal(operationIds.length, 2);
  assert.ok(operationIds.every((id) => /^[0-9a-f-]{36}$/i.test(id)));
  assert.ok(operationIds.every((id) => result.content[0].text.includes(id)));
  assert.match(result.content[0].text, /batch-one: .*files 1 · checks 1 · risks 0/);
  assert.match(result.content[0].text, /batch-two: .*files 1 · checks 1 · risks 0/);
  assert.equal(pi.messages.length, 0, "waited batch suppresses duplicate notifications");
  assert.equal(readRegistry(cwd).length, 2);
  await execute("herd_close", { target: "batch-one" });
  await execute("herd_close", { target: "batch-two" });
}));

test("spawn deadline starts at task launch rather than worker startup", async () => withHarness(async ({ cwd, herdr, execute }) => {
  herdr.startDelayMs = 60;
  const before = Date.now();
  const spawned = await execute("herd_spawn", { name: "deadline-launch", task: "deadline task", persistent: true, timeoutMs: 1_000 });
  const active = readRegistry(cwd)[0].activeOperation;
  assert.ok(Date.parse(active.startedAt) >= before + 50, "startup time must not consume the task deadline");
  assert.equal(Date.parse(active.deadlineAt) - Date.parse(active.startedAt), 1_000);
  assert.equal(active.operationId, spawned.details.operation.operationId);
  await execute("herd_close", { target: "deadline-launch" });
}));

test("per-worker waitTimeoutMs lets completed short waits coexist with longer siblings", async () => withHarness(async ({ herdr, execute }) => {
  const waiting = execute("herd_spawn", {
    workers: [
      { name: "quick-worker", task: "quick", persistent: true, wait: true, waitTimeoutMs: 250 },
      { name: "slow-worker", task: "slow", persistent: true, wait: true, waitTimeoutMs: 1_000 },
    ],
  });
  await waitFor(() => herdr.pending.size === 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  herdr.complete("quick-worker", "idle", completionRaw());
  await new Promise((resolve) => setTimeout(resolve, 300));
  herdr.complete("slow-worker", "idle", completionRaw());
  const result = await waiting;
  assert.match(result.content[0].text, /Completed|quick-worker: completed/);
  await execute("herd_close", { target: "quick-worker" });
  await execute("herd_close", { target: "slow-worker" });
}));

test("per-worker waitTimeoutMs bounds batch inline waiting", async () => withHarness(async ({ herdr, execute }) => {
  const started = Date.now();
  await assert.rejects(() => execute("herd_spawn", {
    workers: [
      { name: "short-wait", task: "short", persistent: true, wait: true, waitTimeoutMs: 100 },
      { name: "long-wait", task: "long", persistent: true, wait: true, waitTimeoutMs: 2_000 },
    ],
  }), /Wait timed out/);
  assert.ok(Date.now() - started < 1_000, "shortest per-worker wait timeout should bound the batch wait");
  assert.ok(herdr.pending.has("short-wait"));
  await execute("herd_close", { target: "short-wait" });
  await execute("herd_close", { target: "long-wait" });
}));

test("busy parent batches completed worker notifications at agent_settled", async () => withHarness(async ({ cwd, herdr, pi, ctx, execute }) => {
  await pi.emit("agent_start", {}, ctx);
  await execute("herd_spawn", {
    tasks: ["notify one", "notify two"], names: ["notify-one", "notify-two"], persistent: true,
    notify: "always",
  });
  await waitFor(() => herdr.pending.size === 2);
  herdr.complete("notify-one", "idle", completionRaw(["one.ts"]));
  herdr.complete("notify-two", "idle", completionRaw(["two.ts"]));
  await waitFor(() => readResults(cwd).length === 2);
  assert.equal(pi.messages.length, 0, "success notifications remain pending while the parent is active");
  assert.ok(readResults(cwd).every((result) => result.delivery === "pending"));
  await pi.emit("agent_settled", {}, ctx);
  assert.equal(pi.messages.length, 1);
  assert.equal(pi.messages[0].message.customType, "herdmesh_batch");
  assert.match(pi.messages[0].message.content, /2 worker completions/);
  assert.deepEqual(pi.messages[0].message.details.results.map((entry) => entry.operationId), readResults(cwd).map((result) => result.operationId));
  assert.ok(Buffer.byteLength(JSON.stringify({ content: pi.messages[0].message.content, details: pi.messages[0].message.details }), "utf8") <= 16 * 1024);
  assert.ok(readResults(cwd).every((result) => result.delivery === "notified"));
  await execute("herd_close", { target: "notify-one" });
  await execute("herd_close", { target: "notify-two" });
}));

test("notification delivery CAS coalesces concurrent settle flushes", async () => withHarness(async ({ cwd, herdr, pi, ctx, execute }) => {
  await pi.emit("agent_start", {}, ctx);
  const spawned = await execute("herd_spawn", { task: "notification CAS race", persistent: true, notify: "always" });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readResults(cwd).length === 1);
  await Promise.all([pi.emit("agent_settled", {}, ctx), pi.emit("agent_settled", {}, ctx), pi.emit("agent_settled", {}, ctx)]);
  assert.equal(pi.messages.length, 1);
  assert.deepEqual(readResults(cwd).map((result) => result.operationId), [spawned.details.operation.operationId]);
  assert.equal(readResults(cwd)[0].delivery, "notified");
  await execute("herd_close", { target: name });
}));

test("batch rollback closes successful workers on startup failure", async () => withHarness(async ({ cwd, herdr, execute }) => {
  herdr.failStartNames.add("batch-fail");
  await assert.rejects(() => execute("herd_spawn", {
    workers: [{ name: "batch-ok", task: "ok", persistent: true }, { name: "batch-fail", task: "fail", persistent: true }],
    maxConcurrency: 2, failureMode: "rollback",
  }), /Batch startup failed; rolled back 1 worker/);
  assert.equal(readRegistry(cwd).length, 0);
  assert.ok(herdr.closedPanes.length >= 1);
}));

test("batch keep-successful returns successful workers after startup failure", async () => withHarness(async ({ cwd, herdr, execute }) => {
  herdr.failStartNames.add("batch-fail");
  const waiting = execute("herd_spawn", {
    workers: [{ name: "batch-ok", task: "ok", persistent: true }, { name: "batch-fail", task: "fail", persistent: true }],
    maxConcurrency: 2, failureMode: "keep-successful", wait: true, waitTimeoutMs: 2_000,
  });
  await waitFor(() => herdr.pending.has("batch-ok"));
  herdr.complete("batch-ok", "idle", completionRaw(["ok.ts"]));
  const result = await waiting;
  assert.match(result.content[0].text, /startup failed: fake start failure: batch-fail/);
  assert.equal(result.details.agent.name, "batch-ok");
  assert.equal(readRegistry(cwd).length, 1);
  await execute("herd_close", { target: "batch-ok" });
}));

test("peerGroup waits for Intercom readiness before launching prompts", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawning = execute("herd_spawn", {
    tasks: ["peer one", "peer two"], names: ["peer-one", "peer-two"], persistent: true,
    peerGroup: true, readinessTimeoutMs: 2_000,
  });
  await waitFor(() => herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "start").length === 2);
  assert.equal(herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "prompt").length, 0);
  const peerStartedAt = Date.now();
  herdr.intercomRoster = [
    { id: "peer-one-id", name: "peer-one", cwd, startedAt: peerStartedAt, connectedAt: peerStartedAt },
    { id: "peer-two-id", name: "peer-two", cwd, startedAt: peerStartedAt, connectedAt: peerStartedAt },
  ];
  const result = await spawning;
  assert.match(result.content[0].text, /peer-one: started/);
  await waitFor(() => herdr.pending.size === 2);
  const prompts = herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "prompt").map(({ args }) => args[3]);
  assert.ok(prompts.every((prompt) => /Every listed peer has passed the Intercom readiness barrier/.test(prompt)));
  assert.match(prompts.find((prompt) => /session name is peer-one/.test(prompt)), /Peers: peer-two/);
  assert.doesNotMatch(prompts.find((prompt) => /session name is peer-one/.test(prompt)), /Peers: peer-one/);
  assert.match(prompts.find((prompt) => /session name is peer-two/.test(prompt)), /Peers: peer-one/);
  assert.doesNotMatch(prompts.find((prompt) => /session name is peer-two/.test(prompt)), /Peers: peer-two/);
  herdr.complete("peer-one", "idle", completionRaw());
  herdr.complete("peer-two", "idle", completionRaw());
  await waitFor(() => readRegistry(cwd).every((agent) => agent.state === "idle"));
  await execute("herd_close", { target: "peer-one" });
  await execute("herd_close", { target: "peer-two" });
}));

test("peerGroup rejects concurrent send while starting and rolls back without a prompt", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawning = execute("herd_spawn", {
    name: "starting-peer", task: "wait for peer readiness", persistent: true,
    peerGroup: true, readinessTimeoutMs: 1_000,
  });
  await waitFor(() => readRegistry(cwd)[0]?.state === "starting");
  await assert.rejects(() => execute("herd_send", { target: "starting-peer", message: "steer before launch" }), /starting|initial task launch/);
  await assert.rejects(() => execute("herd_ask", { target: "starting-peer", message: "ask before launch" }), /starting|initial task launch/);
  await assert.rejects(() => execute("herd_resume", { target: "starting-peer", task: "resume before launch" }), /starting|initial task launch/);
  await assert.rejects(() => execute("herd_interrupt", { target: "starting-peer" }), /starting|initial task launch/);
  await assert.rejects(() => spawning, /Intercom readiness timed out/);
  assert.equal(readRegistry(cwd).length, 0);
  assert.equal(herdr.calls.some(({ args }) => args[0] === "agent" && args[1] === "prompt" && args[3] !== "/exit"), false);
  // closeChild may use its normal ctrl+c fallback after the cleanup /exit;
  // importantly, no task/steering prompt was delivered above.
  assert.equal(herdr.closedPanes.length, 1);
}));

test("peerGroup rejects stale same-name and wrong-cwd identities", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const stale = Date.now();
  herdr.intercomRoster = [{ id: "stale-id", name: "identity-peer", cwd: "/wrong/project", startedAt: stale, connectedAt: stale }];
  await assert.rejects(() => execute("herd_spawn", {
    name: "identity-peer", task: "must not match stale presence", persistent: true,
    peerGroup: true, readinessTimeoutMs: 1_000,
  }), /Intercom readiness timed out/);
  assert.equal(readRegistry(cwd).length, 0);
}));

test("peerGroup size is bounded before startup", async () => withHarness(async ({ herdr, execute }) => {
  await assert.rejects(() => execute("herd_spawn", {
    tasks: Array.from({ length: 33 }, (_, index) => `peer ${index}`), peerGroup: true,
  }), /peerGroup supports at most 32 workers/);
  assert.equal(herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "start").length, 0);
}));

test("peerGroup readiness timeout rolls back the group", async () => withHarness(async ({ cwd, execute }) => {
  await assert.rejects(() => execute("herd_spawn", {
    tasks: ["peer one", "peer two"], names: ["missing-one", "missing-two"], persistent: true,
    peerGroup: true, readinessTimeoutMs: 1_000, failureMode: "keep-successful",
  }), /Intercom readiness timed out/);
  assert.equal(readRegistry(cwd).length, 0);
}));

test("peerGroup abort during readiness rolls back inert workers", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const controller = new AbortController();
  const spawning = execute("herd_spawn", {
    tasks: ["peer one", "peer two"], names: ["abort-one", "abort-two"], persistent: true,
    peerGroup: true, readinessTimeoutMs: 10_000, failureMode: "keep-successful",
  }, controller.signal);
  await waitFor(() => herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "start").length === 2);
  controller.abort();
  await assert.rejects(() => spawning, /aborted|Operation aborted/i);
  assert.equal(readRegistry(cwd).length, 0);
}));

test("prompt and batch budgets count UTF-8 bytes before launch", async () => withHarness(async ({ herdr, execute }) => {
  const oversized = "😀".repeat(16_300);
  await assert.rejects(() => execute("herd_spawn", { task: oversized }), /Rendered prompt.*UTF-8 bytes/);
  assert.equal(herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "start").length, 0);
  await assert.rejects(() => execute("herd_spawn", {
    workers: [
      { task: "😀".repeat(16_000), name: "budget-one" },
      { task: "😀".repeat(16_000), name: "budget-two" },
      { task: "😀".repeat(16_000), name: "budget-three" },
      { task: "😀".repeat(16_000), name: "budget-four" },
    ],
  }), /Batch rendered prompts exceed/);
  assert.equal(herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "start").length, 0);
}));

test("fork preflight reports measurements and launches no pane", async () => withHarness(async ({ cwd, herdr, ctx, execute }) => {
  const parentSession = path.join(cwd, "parent-session.jsonl");
  fs.writeFileSync(parentSession, "parent");
  const snapshot = path.join(cwd, "oversized-snapshot.jsonl");
  fs.writeFileSync(snapshot, "😀".repeat(20_000));
  ctx.sessionManager = {
    getSessionFile: () => parentSession,
    getLeafId: () => "leaf-1",
    createBranchedSession: () => snapshot,
    setSessionFile: () => undefined,
  };
  await assert.rejects(() => execute("herd_spawn", { task: "fork", context: "fork" }), (error) => {
    assert.match(error.message, /Fork context rejected/);
    assert.match(error.message, /measured \d+ serialized UTF-8 bytes/);
    assert.match(error.message, /limits are 49152 bytes and 12000 tokens/);
    assert.match(error.message, /failed checks: serialized bytes, estimated tokens/);
    return true;
  });
  assert.equal(herdr.calls.some(({ args }) => args[0] === "tab" || args[0] === "pane" || args[0] === "agent" && args[1] === "start"), false);
}));

test("handoff context files reject UTF-8 control and injection bytes", async () => withHarness(async ({ herdr, execute }) => {
  await assert.rejects(() => execute("herd_spawn", {
    task: "handoff", context: "handoff", handoff: "summary", contextFiles: ["safe.ts\ninjected instructions"],
  }), /single line without control characters/);
  await assert.rejects(() => execute("herd_spawn", {
    task: "handoff", context: "handoff", handoff: "summary", contextFiles: ["😀".repeat(129)],
  }), /exceeds 512 UTF-8 bytes/);
  assert.equal(herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "start").length, 0);
}));

test("handoff context is injected into the worker prompt", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", {
    task: "handoff task", persistent: true, context: "handoff", handoff: "Review the focused change", contextFiles: ["src/a.ts", "test/a.test.ts"],
  });
  const prompt = herdr.calls.find(({ args }) => args[0] === "agent" && args[1] === "prompt" && args[2] === spawnedName(spawned));
  assert.match(prompt.args[3], /Curated handoff:\nReview the focused change/);
  assert.match(prompt.args[3], /- src\/a\.ts/);
  assert.match(prompt.args[3], /- test\/a\.test\.ts/);
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.state === "idle");
}));

test("notify never suppresses completion delivery", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "silent", notify: "never" });
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readResults(cwd).length === 1);
  assert.equal(pi.messages.length, 0);
  assert.equal(readResults(cwd)[0].delivery, "wait-suppressed");
}));

test("blockers-only notifies blocked workers but not completed workers", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const completed = await execute("herd_spawn", { task: "quiet success", persistent: true, notify: "blockers-only" });
  herdr.complete(spawnedName(completed), "idle", completionRaw());
  await waitFor(() => readResults(cwd).length === 1);
  assert.equal(pi.messages.length, 0);
  const blocked = await execute("herd_spawn", { task: "needs input", persistent: true, notify: "blockers-only" });
  herdr.complete(spawnedName(blocked), "blocked", "blocked by input");
  await waitFor(() => pi.messages.length === 1);
  assert.equal(pi.messages[0].message.customType, "herdmesh_blocked");
  await execute("herd_close", { target: spawnedName(completed) });
  await execute("herd_close", { target: spawnedName(blocked) });
}));

test("fallback output is re-read after an empty idle-boundary snapshot", async () => withHarness(async ({ herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "racy fallback", persistent: true, notify: "always" });
  const name = spawnedName(spawned);
  const prompt = herdr.calls.find(({ args }) => args[0] === "agent" && args[1] === "prompt" && args[2] === name).args[3];
  const marker = prompt.match(/\[HERDMESH_OPERATION:[0-9a-f-]{36}\]/i)[0];
  herdr.readSequences.set(name, ["", `${marker}\nlate fallback output`]);
  herdr.complete(name, "idle", "unused");
  await waitFor(() => pi.messages.length === 1);
  assert.equal(pi.messages[0].message.details.report.raw, "late fallback output");
  await execute("herd_close", { target: name });
}));

test("herd_report grace window wins over an idle-boundary scraping race", async () => withHarness(async ({ herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "racy structured report", persistent: true, notify: "always" });
  const parentPane = process.env.HERDR_PANE_ID;
  herdr.complete(spawnedName(spawned), "idle", "fallback must lose");
  await new Promise((resolve) => setTimeout(resolve, 25));
  process.env.HERDR_PANE_ID = spawned.details.agent.paneId;
  try {
    await execute("herd_report", { outcome: "completed", summary: "late structured report" });
  } finally {
    process.env.HERDR_PANE_ID = parentPane;
  }
  await waitFor(() => pi.messages.length === 1);
  assert.equal(pi.messages[0].message.details.report.raw, "late structured report");
  await execute("herd_close", { target: spawnedName(spawned) });
}));

test("herd_list reconciles every committed blocker outcome over idle pane state", async () => withHarness(async ({ cwd, herdr, execute }) => {
  for (const outcome of ["blocked", "failed", "interrupted"]) {
    const spawned = await execute("herd_spawn", { task: `${outcome} reconciliation`, name: `reconcile-${outcome}`, persistent: true, notify: "never" });
    const name = spawnedName(spawned);
    const parentPane = process.env.HERDR_PANE_ID;
    process.env.HERDR_PANE_ID = spawned.details.agent.paneId;
    try { await execute("herd_report", { outcome, summary: `${outcome} committed` }); }
    finally { process.env.HERDR_PANE_ID = parentPane; }
    herdr.live.get(name).agent_status = "idle";
    const listed = await execute("herd_list", {});
    assert.equal(listed.details.agents.find((agent) => agent.name === name).state, outcome);
    assert.equal(readRegistry(cwd).find((agent) => agent.name === name).state, outcome);
    await execute("herd_close", { target: name });
  }
}));

test("herd_list preserves a matching terminal report over idle pane state", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "terminal reconciliation", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  const parentPane = process.env.HERDR_PANE_ID;
  process.env.HERDR_PANE_ID = spawned.details.agent.paneId;
  try {
    await execute("herd_report", { outcome: "blocked", summary: "needs input" });
  } finally {
    process.env.HERDR_PANE_ID = parentPane;
  }
  herdr.live.get(name).agent_status = "idle";
  const listed = await execute("herd_list", {});
  assert.equal(listed.details.agents.find((agent) => agent.name === name).state, "blocked");
  assert.equal(readRegistry(cwd)[0].state, "blocked");
  await execute("herd_close", { target: name });
}));

test("herd_list ignores a stale terminal report from an older operation", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "stale report setup", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  const current = readRegistry(cwd)[0];
  const newer = createOperation("resume", "new generation");
  writeRegistry(cwd, [{ ...current, state: "working", activeOperation: newer, submittedReport: {
    operationId: spawned.details.operation.operationId,
    report: { outcome: "blocked", files: [], checks: [], risks: [], raw: "old generation" },
  } }]);
  herdr.live.get(name).agent_status = "idle";
  const listed = await execute("herd_list", {});
  assert.equal(listed.details.agents.find((agent) => agent.name === name).state, "idle");
  assert.equal(readRegistry(cwd)[0].state, "idle");
  await execute("herd_close", { target: name });
}));

test("herd_report stores a structured report from the worker pane", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "structured report", persistent: true, notify: "always" });
  const parentPane = process.env.HERDR_PANE_ID;
  process.env.HERDR_PANE_ID = spawned.details.agent.paneId;
  try {
    const submitted = await execute("herd_report", {
      outcome: "completed", files: ["lifecycle.e2e.test.mjs"], checks: ["test file"], risks: [], summary: "Structured worker summary",
    });
    assert.equal(submitted.terminate, true);
  } finally {
    process.env.HERDR_PANE_ID = parentPane;
  }
  assert.equal(readRegistry(cwd)[0].submittedReport.report.raw, "Structured worker summary");
  herdr.complete(spawnedName(spawned), "idle", "unstructured fallback that must not win");
  await waitFor(() => pi.messages.length === 1);
  assert.equal(pi.messages[0].message.details.report.raw, "Structured worker summary");
  assert.deepEqual(pi.messages[0].message.details.report.files, ["lifecycle.e2e.test.mjs"]);
  await execute("herd_close", { target: spawnedName(spawned) });
}));

test("herd_ask uses a managed correlated operation and persists its result", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "ask owner", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw(["initial.ts"]));
  await waitFor(() => readRegistry(cwd)[0]?.state === "idle");
  const asking = execute("herd_ask", { target: name, message: "What changed?" });
  await waitFor(() => herdr.pending.has(name));
  const prompt = herdr.calls.findLast(({ args }) => args[0] === "agent" && args[1] === "prompt" && args[2] === name).args[3];
  const operationId = prompt.match(/\[HERDMESH_OPERATION:([0-9a-f-]{36})\]/i)[1];
  herdr.complete(name, "idle", `\n[HERDMESH_OPERATION:${operationId}]\nanswer from worker`);
  const result = await asking;
  assert.equal(result.details.operation.operationId, operationId);
  assert.equal(result.details.operation.kind, "ask");
  assert.equal(result.details.report.raw, "answer from worker");
  const stored = findResult(cwd, operationId);
  assert.equal(stored.operationId, operationId);
  assert.equal(stored.outcome, "completed");
  assert.equal((await execute("herd_result", { operationId, full: true })).details.operation.operationId, operationId);
  await execute("herd_close", { target: name });
}));

test("herd_ask persists blocked terminal results", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "ask blocked setup", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.state === "idle");
  const asking = execute("herd_ask", { target: name, message: "Can you proceed?" });
  await waitFor(() => herdr.pending.has(name));
  herdr.complete(name, "blocked", "blocked: needs input");
  const result = await asking;
  assert.equal(result.details.report.outcome, "blocked");
  assert.equal(findResult(cwd, result.details.operation.operationId).outcome, "blocked");
}));

test("herd_ask abort after claim restores only the unlaunched generation", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "pre-launch ask abort setup", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.state === "idle");
  const previous = readRegistry(cwd)[0].activeOperation;
  let reads = 0;
  const stagedAbort = {
    get aborted() { reads += 1; return reads >= 3; },
    addEventListener() {},
    removeEventListener() {},
  };
  await assert.rejects(() => execute("herd_ask", { target: name, message: "do not launch" }, stagedAbort), /Operation aborted/);
  const restored = readRegistry(cwd)[0];
  assert.equal(restored.state, "idle");
  assert.equal(restored.activeOperation.operationId, previous.operationId);
  assert.equal(restored.activeOperation.status, "completed");
  assert.equal(herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "prompt" && args[2] === name).length, 1, "only the original spawn prompt was launched");
  await execute("herd_close", { target: name });
}));

test("herd_ask abort leaves live work active for later correlated recovery", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "ask abort setup", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.state === "idle");
  const controller = new AbortController();
  const asking = execute("herd_ask", { target: name, message: "Abort this wait", timeoutMs: 2_000 }, controller.signal);
  await waitFor(() => herdr.pending.has(name));
  const operationId = readRegistry(cwd)[0].activeOperation.operationId;
  controller.abort();
  await assert.rejects(() => asking, /Wait aborted/);
  assert.equal(readRegistry(cwd)[0].activeOperation.operationId, operationId);
  assert.equal(readRegistry(cwd)[0].activeOperation.status, "active");
  herdr.complete(name, "idle", completionRaw(["recovered.ts"]));
  await waitFor(() => findResult(cwd, operationId)?.outcome === "completed");
  assert.equal(findResult(cwd, operationId).operationId, operationId);
  await execute("herd_close", { target: name });
}));

test("concurrent herd_ask calls atomically claim one idle generation", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "concurrent ask setup", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.state === "idle");
  const asks = [execute("herd_ask", { target: name, message: "first" }), execute("herd_ask", { target: name, message: "second" })];
  const settledPromise = Promise.allSettled(asks);
  await waitFor(() => herdr.pending.size === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(readRegistry(cwd)[0].activeOperation.kind, "ask");
  const operationId = readRegistry(cwd)[0].activeOperation.operationId;
  herdr.complete(name, "idle", `[HERDMESH_OPERATION:${operationId}]\nclaimed answer`);
  const settled = await settledPromise;
  const winner = settled.find((entry) => entry.status === "fulfilled");
  assert.equal(winner.status, "fulfilled");
  assert.equal(winner.value.details.operation.operationId, operationId);
  await execute("herd_close", { target: name });
}));

test("herd_ask rejects unmanaged live panes without prompting", async () => withHarness(async ({ herdr, execute }) => {
  herdr.live.set("unmanaged", { agent: "unmanaged", name: "unmanaged", pane_id: "unmanaged-pane", agent_status: "idle" });
  const promptCount = () => herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "prompt" && args[2] === "unmanaged").length;
  await assert.rejects(() => execute("herd_ask", { target: "unmanaged", message: "unsafe" }), /only asks workers owned/);
  assert.equal(promptCount(), 0);
}));

test("herd_interrupt never sends ESC or rewrites a terminal operation", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "interrupt stale", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  const terminal = readRegistry(cwd)[0].activeOperation;
  const escCount = () => herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "send-keys").length;
  await assert.rejects(() => execute("herd_interrupt", { target: name }), /no active operation/);
  assert.equal(escCount(), 0);
  assert.equal(readRegistry(cwd)[0].activeOperation.operationId, terminal.operationId);
  assert.equal(readRegistry(cwd)[0].activeOperation.status, "completed");
  await execute("herd_close", { target: name });
}));

test("interrupt ESC failure releases the reservation and recovers monitoring", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "interrupt ESC failure", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.failSendKeys = true;
  await assert.rejects(() => execute("herd_interrupt", { target: name }), /fake ESC failure/);
  assert.equal(readRegistry(cwd)[0].activeOperation.status, "active");
  assert.equal(readRegistry(cwd)[0].interruptReservation, undefined);
  herdr.failSendKeys = false;
  herdr.complete(name, "idle", completionRaw(["recovered-after-esc.ts"]));
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  await execute("herd_close", { target: name });
}));

test("interrupt reserves its generation before delayed ESC and rejects replacement turns", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "interrupt reservation race", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.sendKeysDelayMs = 60;
  const interrupting = execute("herd_interrupt", { target: name });
  await waitFor(() => herdr.calls.some(({ args }) => args[0] === "agent" && args[1] === "send-keys"));
  assert.equal(readRegistry(cwd)[0].interruptReservation, readRegistry(cwd)[0].activeOperation.operationId);
  herdr.live.get(name).agent_status = "idle";
  await assert.rejects(() => execute("herd_resume", { target: name, task: "must not replace interrupt target" }), /changed generation|already working/);
  await interrupting;
  assert.equal(readRegistry(cwd)[0].activeOperation.status, "interrupted");
  assert.equal(readRegistry(cwd)[0].activeOperation.operationId, spawned.details.operation.operationId);
  await execute("herd_close", { target: name });
}));

test("herd_list eventually removes terminal missing entries", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "terminal stale pane", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.activeOperation?.status === "completed");
  assert.equal(readRegistry(cwd)[0].state, "idle");
  herdr.live.delete(name);
  await execute("herd_list", {});
  await new Promise((resolve) => setTimeout(resolve, 30));
  await execute("herd_list", {});
  assert.equal(readRegistry(cwd).length, 0);
}));

test("stale monitor settlement cannot overwrite a replacement generation", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { name: "stale-monitor", task: "stale monitor", persistent: true, notify: "never" });
  const name = spawnedName(spawned);
  // Hold the monitor between Herdr's terminal observation and its report read,
  // then install a replacement generation exactly in that interleaving.
  herdr.readDelayMs = 120;
  herdr.complete(name, "idle", completionRaw(["stale.ts"]));
  await waitFor(() => herdr.calls.some(({ args }) => args[0] === "agent" && args[1] === "read" && args[2] === name));
  const current = readRegistry(cwd)[0];
  const replacement = createOperation("resume", "replacement generation");
  writeRegistry(cwd, [{ ...current, state: "working", activeOperation: replacement, completionReport: undefined }]);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const final = readRegistry(cwd)[0];
  assert.equal(final.activeOperation.operationId, replacement.operationId);
  assert.equal(final.state, "working");
}));

test("herd_list tolerates transient pane disappearance then fails persistent absence", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { task: "stale pane", notify: "never" });
  const name = spawnedName(spawned);
  const paneId = spawned.details.agent.paneId;
  herdr.live.delete(name);
  const first = await execute("herd_list", {});
  assert.match(first.content[0].text, /unknown/);
  assert.equal(readResults(cwd).length, 0);
  herdr.live.set(name, { agent: name, name, pane_id: paneId, agent_status: "working" });
  await execute("herd_list", {});
  assert.equal(readResults(cwd).length, 0);
  herdr.live.delete(name);
  await execute("herd_list", {});
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readResults(cwd)[0]?.outcome === "failed", 3_000);
  assert.equal(readRegistry(cwd).length, 0);
  assert.match(readResults(cwd)[0].report.raw, /disappeared/);
}));
