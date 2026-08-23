import assert from "node:assert/strict";
import test from "node:test";
import * as transientModule from "./transient.ts";
import {
  createTransientApi,
  type TransientClientLike,
} from "./transient.ts";
import type { SessionInfo } from "./types.ts";

const config = { brokerCommand: "mock", brokerArgs: [], confirmSend: false as const, inboundTrigger: "always" as const, enabled: true, replyHint: true };

function peer(id: string, connectedAt?: number): SessionInfo {
  return { id, name: id, cwd: "/work", model: "test", pid: 1, startedAt: 100, lastActivity: 100, ...(connectedAt === undefined ? {} : { connectedAt }) };
}

function fakeClient(overrides: Partial<TransientClientLike> = {}): TransientClientLike {
  return {
    on: () => undefined,
    connect: async () => undefined,
    disconnect: async () => undefined,
    send: async (_to, options) => ({ id: "mock-message", delivered: true, reason: options.text }),
    listSessions: async () => [],
    ...overrides,
  };
}

function install(client: TransientClientLike, configOverride = config) {
  return createTransientApi({
    loadConfig: () => configOverride,
    spawnBrokerIfNeeded: async () => undefined,
    createClient: () => client,
    randomUUID: () => "00000000-0000-0000-0000-000000000001",
  });
}

test("does not expose a mutable test dependency seam", () => {
  assert.equal("setTransientDependenciesForTests" in transientModule, false);
});

test("validates empty transient targets and text before broker setup", async () => {
  let setupCalls = 0;
  const { sendTransient } = createTransientApi({
    loadConfig: () => config,
    spawnBrokerIfNeeded: async () => { setupCalls += 1; },
    createClient: () => fakeClient(),
    randomUUID: () => "00000000-0000-0000-0000-000000000001",
  });
  await assert.rejects(sendTransient("  ", "hello"), /target must not be empty/);
  await assert.rejects(sendTransient("peer", " \n"), /message must not be empty/);
  assert.equal(setupCalls, 0);
});

test("disabled config rejects without creating a client", async () => {
  let created = false;
  const { listTransient } = createTransientApi({
    loadConfig: () => ({ ...config, enabled: false }),
    spawnBrokerIfNeeded: async () => undefined,
    createClient: () => { created = true; return fakeClient(); },
    randomUUID: () => "00000000-0000-0000-0000-000000000001",
  });
  await assert.rejects(listTransient(), /Intercom is disabled/);
  assert.equal(created, false);
});

test("successful send disconnects the transient client and forwards options", async () => {
  const calls: Array<{ kind: string; value?: unknown }> = [];
  const client = fakeClient({
    on: (event) => { calls.push({ kind: "on", value: event }); },
    connect: async (session, id) => { calls.push({ kind: "connect", value: { session, id } }); },
    send: async (to, options) => { calls.push({ kind: "send", value: { to, options } }); return { id: "sent", delivered: true, deliveryState: "queued" }; },
    disconnect: async () => { calls.push({ kind: "disconnect" }); },
  });
  const { sendTransient } = install(client);
  const result = await sendTransient("peer", "hello", { cwd: "/tmp", model: "mock-model", attachments: [{ type: "snippet", name: "x.ts", content: "x" }], replyTo: "ask-1", timeoutMs: 100 });
  assert.deepEqual(result, { id: "sent", delivered: true, deliveryState: "queued" });
  assert.equal(calls.filter((call) => call.kind === "disconnect").length, 1);
  const connect = calls.find((call) => call.kind === "connect")?.value as any;
  assert.equal(connect.id, "00000000-0000-0000-0000-000000000001");
  assert.equal(connect.session.cwd, "/tmp");
  assert.equal(connect.session.model, "mock-model");
  assert.deepEqual((calls.find((call) => call.kind === "send")?.value as any).options, {
    text: "hello",
    attachments: [{ type: "snippet", name: "x.ts", content: "x" }],
    replyTo: "ask-1",
  });
});

test("operation errors still disconnect the transient client", async () => {
  let disconnected = 0;
  const { sendTransient } = install(fakeClient({
    send: async () => { throw new Error("mock send failed"); },
    disconnect: async () => { disconnected += 1; },
  }));
  await assert.rejects(sendTransient("peer", "hello"), /mock send failed/);
  assert.equal(disconnected, 1);
});

test("timeout rejects and cleans up a hanging roster operation", async () => {
  let disconnected = 0;
  let pendingTimer: NodeJS.Timeout | undefined;
  const { listTransient } = install(fakeClient({
    // Keep one referenced handle so the production timer's unref() does not
    // make this deliberately hanging operation disappear from the test loop.
    listSessions: async () => new Promise<SessionInfo[]>(() => { pendingTimer = setTimeout(() => undefined, 1_000); }),
    disconnect: async () => { disconnected += 1; if (pendingTimer) clearTimeout(pendingTimer); },
  }));
  await assert.rejects(listTransient({ timeoutMs: 10 }), /timed out after 10ms/);
  assert.equal(disconnected, 1);
});

test("listTransient adds a conservative connectedAt fallback", async () => {
  const { listTransient } = install(fakeClient({ listSessions: async () => [peer("old"), peer("new", 200)] }));
  assert.deepEqual(await listTransient(), [
    { ...peer("old"), connectedAt: 100 },
    { ...peer("new", 200) },
  ]);
});
