import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHerdmeshExtension, formatCompletionMessage } from "./herdmesh.ts";
import { createOperation } from "./lifecycle.ts";
import { readRegistry, writeRegistry } from "./registry.ts";
import { readResults, commitResult } from "./result-store.ts";

class FakeHerdr {
  constructor() {
    this.calls = [];
    this.live = new Map([["parent", { agent: "parent", name: "parent", pane_id: "parent-pane", agent_status: "idle" }]]);
    this.output = new Map();
    this.pending = new Map();
    this.closedPanes = [];
    this.nextPane = 1;
    this.failStart = false;
    this.failStartNames = new Set();
    this.startDelayMs = 0;
    this.intercomRoster = [];
    this.activeStarts = 0;
    this.maxActiveStarts = 0;
    this.readDelayMs = 0;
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
        if (this.startDelayMs) await new Promise((resolve) => setTimeout(resolve, this.startDelayMs));
        if (this.failStart || this.failStartNames.has(name)) throw new Error(`fake start failure: ${name}`);
        const paneId = args[args.indexOf("--pane") + 1];
        this.live.set(name, { agent: name, name, pane_id: paneId, agent_status: "working" });
        return { ok: true };
      } finally {
        this.activeStarts--;
      }
    }
    if (args[0] === "agent" && args[1] === "list") return { agents: [...this.live.values()] };
    if (args[0] === "agent" && args[1] === "read") {
      if (this.readDelayMs) await new Promise((resolve) => setTimeout(resolve, this.readDelayMs));
      return this.output.get(args[2]) ?? "";
    }
    if (args[0] === "agent" && args[1] === "wait") return { ok: true };
    if (args[0] === "agent" && args[1] === "send-keys") return { ok: true };
    if (args[0] === "pane" && args[1] === "close") {
      this.closedPanes.push(args[2]);
      for (const [name, agent] of this.live) if (agent.pane_id === args[2]) this.live.delete(name);
      return { ok: true };
    }
    if (args[0] === "agent" && args[1] === "prompt") {
      const name = args[2];
      // Exercise closeChild's fast fallback without sleeping through its production grace period.
      if (args[3] === "/exit") throw new Error("fake exit unavailable");
      if (!args.includes("--wait")) return { ok: true };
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
  createHerdmeshExtension({ runner: herdr.run.bind(herdr), listIntercom: async () => herdr.intercomRoster })(pi);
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
  const result = await execute("herd_spawn", { task: "ephemeral task" });
  const name = spawnedName(result);
  herdr.complete(name, "idle", completionRaw());
  await waitFor(() => readRegistry(cwd).length === 0);
  assert.equal(pi.messages.length, 1);
  assert.equal(pi.messages[0].message.customType, "herdmesh_complete");
  assert.equal(pi.messages[0].message.details.report.outcome, "completed");
  assert.ok(herdr.closedPanes.includes(result.details.agent.paneId));
}));

 test("persistent spawn completion retains terminal operation details", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const result = await execute("herd_spawn", { task: "persistent task", persistent: true });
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
}));

test("spawn aligns Pi/intercom name and teaches direct peer coordination", async () => withHarness(async ({ cwd, herdr, execute }) => {
  const spawned = await execute("herd_spawn", { name: "ping-player", task: "play directly with pong", persistent: true });
  const start = herdr.calls.find(({ args }) => args[0] === "agent" && args[1] === "start");
  assert.deepEqual(start.args.slice(-2), ["--name", "ping-player"]);
  const prompt = herdr.calls.find(({ args }) => args[0] === "agent" && args[1] === "prompt");
  assert.match(prompt.args[3], /Your Pi\/intercom session name is ping-player/);
  assert.match(prompt.args[3], /use intercom send\/ask with the peer's explicit name/);
  assert.match(prompt.args[3], /\[HERDMESH_OPERATION:[0-9a-f-]{36}\]$/i);
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readRegistry(cwd)[0]?.state === "idle");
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

 test("close during a pending prompt suppresses a later success notification", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const result = await execute("herd_spawn", { task: "close pending", persistent: true });
  const name = spawnedName(result);
  await execute("herd_close", { target: name });
  await waitFor(() => readRegistry(cwd).length === 0);
  herdr.complete(name, "idle", completionRaw());
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pi.messages.length, 0);
  assert.equal(herdr.pending.size, 0);
}));

 test("session_start recovers a managed worker and reports completion", async () => withHarness(async ({ cwd, pi, herdr }) => {
  const operation = createOperation("spawn", "recovered task");
  const item = {
    id: "recovered-id", name: "recovered-worker", role: "worker", paneId: "recovered-pane",
    parentPaneId: "parent-pane", cwd, task: "recovered task", state: "working", persistent: true,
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
    parentPaneId: "parent-pane", cwd, task: "legacy task", state: "working", persistent: true,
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

 test("herd_send to a working worker preserves its active operation", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const result = await execute("herd_spawn", { task: "send steering", persistent: true });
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
  assert.equal(resumed.content[0].text, "NEW TURN ONLY");
  assert.equal(resumed.details.operation.kind, "resume");
  assert.equal(readRegistry(cwd)[0].activeOperation.operationId, resumed.details.operation.operationId);
  assert.equal(readResults(cwd).at(-1).operationId, resumed.details.operation.operationId);
  assert.equal(pi.messages.length, 1, "waited resume must suppress an automatic duplicate notification");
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
  assert.match(spawned.content[0].text, /started · [0-9a-f]{8}/i);
  herdr.complete(spawnedName(spawned), "idle", completionRaw());
  await waitFor(() => readResults(cwd).length === 1);
  assert.equal(readRegistry(cwd).length, 0);
  const compact = await execute("herd_result", { operationId: spawned.details.operation.operationId });
  assert.equal(compact.details.action, "result");
  assert.match(compact.content[0].text, new RegExp(`${spawnedName(spawned)}: completed · spawn [0-9a-f]{8} · files 1 · checks 1 · risks 0`, "i"));
  assert.ok(!compact.content[0].text.includes("fake test"));
  const full = await execute("herd_result", { operationId: spawned.details.operation.operationId, full: true });
  assert.equal(JSON.parse(full.content[0].text).report.raw, completionRaw());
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
  const spawned = await execute("herd_spawn", { task: "notification retry", persistent: true });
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

test("completion formatter is compact and bounded", () => {
  const report = { outcome: "failed", raw: `Summary line\n${"RAW_SENTINEL ".repeat(600)}`, files: ["a".repeat(300), "b", "c", "d"], checks: ["check"], risks: ["risk"] };
  const content = formatCompletionMessage("worker", "failed", { kind: "spawn", operationId: "123456789abcdef" }, report);
  assert.ok(content.length <= 1200);
  assert.match(content, /worker=worker status=failed kind=spawn opId=12345678/);
  assert.match(content, /Summary: Summary line/);
  assert.equal(content.match(/Files:/g)?.length, 3);
  assert.ok(!content.includes("RAW_SENTINEL"));
  assert.ok(content.includes("a".repeat(157)));
});

test("tool descriptions and prompt guideline stay within context budget", async () => withHarness(async ({ pi }) => {
  const tools = [...pi.tools.values()].filter((tool) => tool.name.startsWith("herd_"));
  assert.equal(tools.length, 12);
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
  await execute("herd_manage", { tools: ["herd_peek", "herd_close"] });
  assert.ok(pi.getActiveTools().includes("herd_peek"));
  assert.ok(pi.getActiveTools().includes("herd_close"));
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

test("long completion stays compact while herd_result retains raw", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "long report", persistent: true });
  const raw = `first line\n${"RAW_SENTINEL ".repeat(600)}`;
  herdr.complete(spawnedName(spawned), "idle", raw);
  await waitFor(() => pi.messages.length === 1);
  assert.ok(pi.messages[0].message.content.length <= 1200);
  assert.ok(!pi.messages[0].message.content.includes("RAW_SENTINEL"));
  const stored = await execute("herd_result", { operationId: spawned.details.operation.operationId, full: true });
  assert.equal(JSON.parse(stored.content[0].text).report.raw.trimEnd(), raw.trimEnd());
}));

test("explicit worker names collide instead of being silently suffixed", async () => withHarness(async ({ execute }) => {
  const first = await execute("herd_spawn", { name: "same-worker", task: "first", persistent: true });
  await assert.rejects(() => execute("herd_spawn", { name: "same-worker", task: "second" }), /Explicit worker name 'same-worker' is already in use/);
  assert.equal(first.details.agent.name, "same-worker");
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
  assert.match(result.content[0].text, /batch-one: .*files 1 · checks 1 · risks 0/);
  assert.match(result.content[0].text, /batch-two: .*files 1 · checks 1 · risks 0/);
  assert.equal(pi.messages.length, 0, "waited batch suppresses duplicate notifications");
  assert.equal(readRegistry(cwd).length, 2);
  await execute("herd_close", { target: "batch-one" });
  await execute("herd_close", { target: "batch-two" });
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
  herdr.intercomRoster = [{ name: "peer-one" }, { name: "peer-two" }];
  const result = await spawning;
  assert.match(result.content[0].text, /peer-one: started/);
  await waitFor(() => herdr.pending.size === 2);
  const prompts = herdr.calls.filter(({ args }) => args[0] === "agent" && args[1] === "prompt").map(({ args }) => args[3]);
  assert.ok(prompts.every((prompt) => /Every listed peer has passed the Intercom readiness barrier/.test(prompt)));
  assert.ok(prompts.every((prompt) => /Peers: peer-one, peer-two/.test(prompt)));
  herdr.complete("peer-one", "idle", completionRaw());
  herdr.complete("peer-two", "idle", completionRaw());
  await waitFor(() => readRegistry(cwd).every((agent) => agent.state === "idle"));
  await execute("herd_close", { target: "peer-one" });
  await execute("herd_close", { target: "peer-two" });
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

test("herd_report grace window wins over an idle-boundary scraping race", async () => withHarness(async ({ herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "racy structured report", persistent: true });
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

test("herd_report stores a structured report from the worker pane", async () => withHarness(async ({ cwd, herdr, pi, execute }) => {
  const spawned = await execute("herd_spawn", { task: "structured report", persistent: true });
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
