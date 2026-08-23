import assert from "node:assert/strict";
import test from "node:test";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { SessionListOverlay } from "./session-list.ts";
import type { SessionInfo } from "../types.ts";

const keys: Record<string, string> = {
  "tui.select.confirm": "enter",
  "tui.select.cancel": "escape",
  "tui.select.up": "up",
  "tui.select.down": "down",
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

function session(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    name: `session-${id}`,
    cwd: "/work/project",
    model: "test-model",
    pid: 1,
    startedAt: 1,
    lastActivity: 1,
    ...overrides,
  };
}

function overlay(
  sessions: SessionInfo[],
  done: (result: SessionInfo | undefined) => void = () => undefined,
  current = session("current", { name: "me" }),
): SessionListOverlay {
  return new SessionListOverlay(theme(), keybindings(), current, sessions, done);
}

test("renders current-session and empty-state labels with accessible keyboard instructions", () => {
  const list = overlay([]);
  const lines = list.render(56);
  const rendered = lines.join("\n");

  assert.match(rendered, /Current Session/);
  assert.match(rendered, /me \(current\)/);
  assert.match(rendered, /Other Sessions/);
  assert.match(rendered, /No other intercom-connected sessions/);
  assert.match(rendered, /enter: Message/);
  assert.match(rendered, /escape: Close/);
  for (const line of lines) assert.ok(visibleWidth(line) <= 56, `line exceeds width: ${line}`);
  assert.deepEqual(list.render(1), ["│"]);
});

test("cancel closes without selection and escape-prefixed input is ignored", () => {
  const results: Array<SessionInfo | undefined> = [];
  const list = overlay([session("one")], result => results.push(result));

  list.handleInput("\x1b[A");
  list.handleInput("\x1b");
  assert.deepEqual(results, [undefined]);
});

test("up and down wrap around the bounds and confirm selects the highlighted row", () => {
  const results: Array<SessionInfo | undefined> = [];
  const sessions = [session("one"), session("two"), session("three")];
  const list = overlay(sessions, result => results.push(result));

  list.handleInput("up");
  list.handleInput("enter");
  assert.equal(results[0]?.id, "three");

  const second = overlay(sessions, result => results.push(result));
  second.handleInput("down");
  second.handleInput("down");
  second.handleInput("down");
  second.handleInput("enter");
  assert.equal(results[1]?.id, "one");
});

test("empty lists ignore navigation and confirmation", () => {
  const results: Array<SessionInfo | undefined> = [];
  const list = overlay([], result => results.push(result));

  for (const key of ["up", "down", "enter", "unknown"]) list.handleInput(key);
  assert.deepEqual(results, []);
});

test("bounds long rosters to eight visible rows and reports the selected position", () => {
  const sessions = Array.from({ length: 12 }, (_, index) => session(`peer-${index}`, {
    name: `peer-${index}`,
    cwd: `/very/long/project/path/${index}/that/needs/truncation`,
  }));
  const list = overlay(sessions);
  for (let index = 0; index < 9; index += 1) list.handleInput("down");

  const lines = list.render(42);
  const rendered = lines.join("\n");
  assert.match(rendered, /10\/12/);
  assert.match(rendered, /peer-9/);
  assert.match(rendered, /…/);
  // Each session occupies a title/path pair, with at most eight sessions in view.
  const visiblePeerTitles = lines.filter(line => /peer-\d+ \(peer-/.test(line));
  assert.ok(visiblePeerTitles.length <= 8, `too many visible sessions: ${visiblePeerTitles.length}`);
  for (const line of lines) assert.ok(visibleWidth(line) <= 42, `line exceeds width: ${line}`);
});
