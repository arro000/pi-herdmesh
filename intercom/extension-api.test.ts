import assert from "node:assert/strict";
import test from "node:test";
import {
  INTERCOM_EXTENSION_REGISTER_EVENT,
  INTERCOM_EXTENSION_REGISTRY_READY_EVENT,
  type IntercomExtensionChannel,
  type IntercomExtensionEvent,
  type IntercomExtensionRegistration,
} from "./extension-api.ts";
import type { SessionInfo } from "./types.ts";

const peer: SessionInfo = {
  id: "peer-1", name: "peer", cwd: "/work", model: "test", pid: 1, startedAt: 1, lastActivity: 1,
};

test("exports stable extension registration event names", () => {
  assert.equal(INTERCOM_EXTENSION_REGISTER_EVENT, "intercom:extension-register");
  assert.equal(INTERCOM_EXTENSION_REGISTRY_READY_EVENT, "intercom:extension-registry-ready");
});

test("channel API carries snapshots, publications, state commits, and roster reads", async () => {
  const published: unknown[] = [];
  const commits: unknown[] = [];
  const channel: IntercomExtensionChannel = {
    namespace: "demo",
    snapshot: () => ({ connected: true, supported: true, owner: { sessionId: "self", epoch: "epoch-1" }, state: { revision: 2, payload: { ok: true } } }),
    publish: (payload, options) => published.push({ payload, options }),
    commitState: (payload, expectedRevision) => commits.push({ payload, expectedRevision }),
    listSessions: async () => [peer],
  };

  assert.deepEqual(channel.snapshot(), {
    connected: true,
    supported: true,
    owner: { sessionId: "self", epoch: "epoch-1" },
    state: { revision: 2, payload: { ok: true } },
  });
  channel.publish({ message: "hello" }, { audience: "capable", ownerOnly: true });
  channel.commitState({ value: 3 }, 2);
  assert.deepEqual(published, [{ payload: { message: "hello" }, options: { audience: "capable", ownerOnly: true } }]);
  assert.deepEqual(commits, [{ payload: { value: 3 }, expectedRevision: 2 }]);
  assert.deepEqual(await channel.listSessions(), [peer]);
});

test("registration receives typed lifecycle and bus events", () => {
  const events: IntercomExtensionEvent[] = [];
  let ready: IntercomExtensionChannel | undefined;
  const registration: IntercomExtensionRegistration = {
    namespace: "demo",
    ownerEligible: true,
    onEvent: (event) => events.push(event),
    onReady: (channel) => { ready = channel; },
  };
  const channel = { namespace: registration.namespace } as IntercomExtensionChannel;
  registration.onReady(channel);
  for (const event of [
    { type: "connection", connected: true, supported: true },
    { type: "owner", owner: { sessionId: "self", epoch: "epoch-1" } },
    { type: "message", fromSessionId: "peer-1", payload: { value: 1 } },
    { type: "state", state: { revision: 1, payload: {} } },
    { type: "state_result", committed: false, revision: 1, reason: "not-owner" },
    { type: "session_joined", session: peer },
    { type: "session_left", sessionId: peer.id },
    { type: "presence_update", session: peer },
  ] satisfies IntercomExtensionEvent[]) {
    registration.onEvent(event);
  }
  assert.equal(ready, channel);
  assert.equal(events.length, 8);
  const stateResult = events.find((event): event is Extract<IntercomExtensionEvent, { type: "state_result" }> => event.type === "state_result");
  assert.equal(stateResult?.reason, "not-owner");
});
