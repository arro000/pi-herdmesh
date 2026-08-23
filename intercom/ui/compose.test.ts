import assert from "node:assert/strict";
import test from "node:test";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ComposeOverlay, type ComposeResult } from "./compose.ts";
import type { IntercomClient } from "../broker/client.ts";
import type { SessionInfo } from "../types.ts";

const keys: Record<string, string> = {
  "tui.select.confirm": "enter",
  "tui.select.cancel": "escape",
  "tui.editor.deleteCharBackward": "backspace",
};

function keybindings(): KeybindingsManager {
  return {
    matches(data: string, action: string): boolean {
      return action === "tui.select.cancel"
        ? data === keys[action] || data === "\x1b"
        : data === keys[action];
    },
    getKeys(action: string): string[] {
      return keys[action] ? [keys[action]] : [];
    },
  } as unknown as KeybindingsManager;
}

function theme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

function target(): SessionInfo {
  return {
    id: "peer-id",
    name: "peer",
    cwd: "/work/peer",
    model: "test-model",
    pid: 2,
    startedAt: 1,
    lastActivity: 1,
  };
}

function tui() {
  const state = { renders: 0 };
  return {
    state,
    value: {
      requestRender: () => { state.renders += 1; },
    } as unknown as TUI,
  };
}

function client(send: IntercomClient["send"]): IntercomClient {
  return { send } as unknown as IntercomClient;
}

function makeOverlay(
  send: IntercomClient["send"] = async () => ({ delivered: true, id: "message-id" }),
  done: (result: ComposeResult) => void = () => undefined,
) {
  const terminal = tui();
  return {
    terminal,
    overlay: new ComposeOverlay(terminal.value, theme(), keybindings(), target(), "peer", client(send), done),
  };
}

test("renders a labelled compose form and keeps every row within narrow bounds", () => {
  const { overlay } = makeOverlay();
  const lines = overlay.render(34);

  assert.match(lines.join("\n"), /Send to: peer/);
  assert.match(lines.join("\n"), /\/work\/peer • test-model/);
  assert.match(lines.join("\n"), /> .*█/);
  assert.match(lines.join("\n"), /enter: Send/);
  assert.match(lines.join("\n"), /escape: Close/);
  for (const line of lines) assert.ok(visibleWidth(line) <= 34, `line exceeds width: ${line}`);

  assert.deepEqual(overlay.render(1), ["│"]);
  assert.deepEqual(overlay.render(0), ["│"]);
});

test("accepts printable input, handles unicode backspace, and ignores escape-prefixed sequences", () => {
  const terminal = tui();
  // Use a real fake terminal to make render invalidation observable.
  const instance = new ComposeOverlay(terminal.value, theme(), keybindings(), target(), "peer", client(async () => ({ delivered: true, id: "unused" })), () => undefined);
  instance.handleInput("hé😀");
  assert.match(instance.render(40).join("\n"), /> hé😀█/);
  const rendersAfterText = terminal.state.renders;
  instance.handleInput("\x1b[A");
  assert.equal(terminal.state.renders, rendersAfterText);
  instance.handleInput("backspace");
  assert.match(instance.render(40).join("\n"), /> hé█/);
  assert.equal(terminal.state.renders, rendersAfterText + 1);

  // The helper's terminal remains independent; this also exercises the normal path.
  const normal = makeOverlay().overlay;
  normal.handleInput("hello");
  assert.match(normal.render(40).join("\n"), /> hello█/);
});

test("escape cancels, while confirming blank input does not send", async () => {
  const results: ComposeResult[] = [];
  let calls = 0;
  const { overlay } = makeOverlay(async () => {
    calls += 1;
    return { delivered: true, id: "unused" };
  }, result => results.push(result));
  overlay.handleInput("   ");
  overlay.handleInput("enter");
  await Promise.resolve();
  assert.equal(calls, 0);
  assert.deepEqual(results, []);

  overlay.handleInput("\x1b");
  assert.deepEqual(results, [{ sent: false }]);
});

test("reports delivery failures and thrown send errors without closing the form", async () => {
  const failed: ComposeResult[] = [];
  const { overlay: notDelivered } = makeOverlay(async () => ({ delivered: false, id: "failed-id", reason: "peer disconnected" }), result => failed.push(result));
  notDelivered.handleInput("hello");
  notDelivered.handleInput("enter");
  await Promise.resolve();
  assert.deepEqual(failed, []);
  assert.match(notDelivered.render(60).join("\n"), /Error: peer disconnected/);
  assert.match(notDelivered.render(60).join("\n"), /> hello█/);

  const { overlay: thrown } = makeOverlay(async () => { throw new Error("network unavailable"); });
  thrown.handleInput("hello");
  thrown.handleInput("enter");
  await Promise.resolve();
  assert.match(thrown.render(60).join("\n"), /Error: network unavailable/);
});

test("sends trimmed text and exposes the returned message id", async () => {
  const results: ComposeResult[] = [];
  let sentText = "";
  const { overlay } = makeOverlay(async (_id, message) => {
    sentText = message.text;
    return { delivered: true, id: "message-id" };
  }, result => results.push(result));
  overlay.handleInput("  hello world  ");
  overlay.handleInput("enter");
  await Promise.resolve();
  assert.equal(sentText, "hello world");
  assert.deepEqual(results, [{ sent: true, messageId: "message-id", text: "hello world" }]);
});
