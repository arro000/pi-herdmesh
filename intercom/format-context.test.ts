import assert from "node:assert/strict";
import test from "node:test";
import { formatContextUsage, formatTokenCount } from "./format-context.ts";
import type { SessionInfo } from "./types.ts";

const session = (updates: Partial<SessionInfo> = {}): SessionInfo => ({
  id: "session",
  cwd: "/work",
  model: "test",
  pid: 1,
  startedAt: 1,
  lastActivity: 1,
  ...updates,
});

test("formats token counts across compact display bounds", () => {
  assert.equal(formatTokenCount(-10), "0");
  assert.equal(formatTokenCount(999.4), "999");
  assert.equal(formatTokenCount(1_000), "1k");
  assert.equal(formatTokenCount(1_432), "1.4k");
  assert.equal(formatTokenCount(10_000), "10k");
  assert.equal(formatTokenCount(99_950), "100k");
  assert.equal(formatTokenCount(144_000), "144k");
});

test("renders percentage and token details only when complete", () => {
  assert.equal(formatContextUsage(session()), "");
  assert.equal(formatContextUsage(session({ contextPct: 72 })), " · 72% ctx");
  assert.equal(
    formatContextUsage(session({ contextPct: 72, contextTokens: 144_000, contextWindow: 200_000 })),
    " · 72% ctx (144k/200k)",
  );
  assert.equal(formatContextUsage(session({ contextPct: 0, contextTokens: 0, contextWindow: 0 })), " · 0% ctx");
  assert.equal(formatContextUsage(session({ contextPct: 101, contextTokens: 1_000, contextWindow: 2_000 })), " · 101% ctx (1k/2k)");
});
