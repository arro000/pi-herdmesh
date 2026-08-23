import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { InlineMessageComponent } from "./inline-message.ts";
import type { Message, SessionInfo } from "../types.ts";

function theme(): Theme {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  } as unknown as Theme;
}

function sender(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: "sender-123456789",
    name: "Alice",
    cwd: "/work/project",
    model: "test-model",
    pid: 10,
    startedAt: 1,
    lastActivity: 1,
    ...overrides,
  };
}

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: "message-123456",
    timestamp: 1,
    content: { text: "A short message from Alice." },
    ...overrides,
  };
}

test("renders a readable framed message with reply, attachment, and reply-to metadata", () => {
  const component = new InlineMessageComponent(
    sender(),
    message({
      replyTo: "original-message-id",
      expectsReply: false,
      content: {
        text: "First paragraph\nSecond paragraph",
        attachments: [{ type: "file", name: "notes.txt", content: "notes" }],
      },
    }),
    theme(),
    "/intercom reply --to message-123456",
  );
  const rendered = component.render(52).join("\n");

  assert.match(rendered, /From: Alice \(\/work\/project\)/);
  assert.match(rendered, /First paragraph/);
  assert.match(rendered, /Second paragraph/);
  assert.match(rendered, /To reply: \/intercom reply/);
  assert.match(rendered, /Attachment: notes\.txt/);
  assert.match(rendered, /Reply to original/);
  assert.match(rendered, /╭/);
  assert.match(rendered, /╰/);
  for (const line of component.render(52)) assert.ok(visibleWidth(line) <= 52, `line exceeds width: ${line}`);
});

test("uses an accessible fallback sender label and handles empty message bodies", () => {
  const component = new InlineMessageComponent(
    sender({ name: undefined, id: "fallback-id-abcdef" }),
    message({ content: { text: "" } }),
    theme(),
  );
  const rendered = component.render(30).join("\n");

  assert.match(rendered, /From: fallback/);
  assert.match(rendered, /╰/);
  for (const line of component.render(30)) assert.ok(visibleWidth(line) <= 30);
});

test("collapsed rendering exposes expansion affordance and compact metadata", () => {
  const component = new InlineMessageComponent(
    sender(),
    message({
      replyTo: "reply-target-id",
      expectsReply: false,
      content: {
        text: "line one\nline two\nline three",
        attachments: [
          { type: "file", name: "a.txt", content: "a" },
          { type: "snippet", name: "b.ts", content: "b" },
        ],
      },
    }),
    theme(),
    "reply-command",
    undefined,
    true,
  );
  const rendered = component.render(80).join("\n");

  assert.match(rendered, /Ctrl\+O expands/);
  assert.match(rendered, /line one line two line three/);
  assert.match(rendered, /To reply: reply-command/);
  assert.match(rendered, /2 attachments/);
  assert.match(rendered, /Reply to reply-ta/);
  assert.equal(rendered.includes("line two\n"), false, "collapsed preview should remain one line");
});

test("truncates safely at tiny widths", () => {
  const component = new InlineMessageComponent(sender(), message({ content: { text: "😀漢字é" } }), theme());

  for (const width of [0, 1, 2]) {
    const lines = component.render(width);
    assert.ok(lines.length >= 1);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `line exceeds width ${width}: ${line}`);
  }
  assert.ok(visibleWidth(component.render(2)[0]) <= 2);
});
