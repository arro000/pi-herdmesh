import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { getAskTimeoutMs, getConfigPath, loadConfig } from "./config.ts";

function withAgentDir<T>(fn: (agentDir: string) => T): T {
  const had = Object.hasOwn(process.env, "PI_CODING_AGENT_DIR");
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-herdmesh-config-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return fn(agentDir);
  } finally {
    if (had) process.env.PI_CODING_AGENT_DIR = previous;
    else delete process.env.PI_CODING_AGENT_DIR;
    rmSync(agentDir, { recursive: true, force: true });
  }
}

test("returns defaults when config is absent and resolves its path", () => {
  withAgentDir((agentDir) => {
    assert.equal(getConfigPath(path.join(agentDir, "intercom")), path.join(agentDir, "intercom", "config.json"));
    assert.deepEqual(loadConfig(), {
      brokerCommand: "npx",
      brokerArgs: ["--no-install", "tsx"],
      confirmSend: false,
      inboundTrigger: "always",
      enabled: true,
      replyHint: true,
    });
  });
});

test("parses and trims supported config values", () => {
  withAgentDir((agentDir) => {
    const intercomDir = path.join(agentDir, "intercom");
    mkdirSync(intercomDir);
    writeFileSync(path.join(intercomDir, "config.json"), JSON.stringify({
      brokerCommand: "  bun  ",
      brokerArgs: ["run", "broker.ts"],
      confirmSend: true,
      inboundTrigger: "replies",
      enabled: false,
      replyHint: false,
      status: "managed",
      stableId: "  stable-peer  ",
    }));
    assert.deepEqual(loadConfig(), {
      brokerCommand: "bun",
      brokerArgs: ["run", "broker.ts"],
      confirmSend: true,
      inboundTrigger: "replies",
      enabled: false,
      replyHint: false,
      status: "managed",
      stableId: "stable-peer",
    });
  });
});

test("rejects malformed JSON and invalid field types with config path context", () => {
  withAgentDir((agentDir) => {
    const intercomDir = path.join(agentDir, "intercom");
    mkdirSync(intercomDir);
    const configPath = path.join(intercomDir, "config.json");
    writeFileSync(configPath, "not json");
    assert.throws(() => loadConfig(), (error) => error instanceof Error && error.message.includes(configPath));

    writeFileSync(configPath, JSON.stringify({ brokerArgs: ["ok", 1] }));
    assert.throws(() => loadConfig(), /brokerArgs.*items must be strings/);
    writeFileSync(configPath, JSON.stringify({ inboundTrigger: "sometimes" }));
    assert.throws(() => loadConfig(), /inboundTrigger/);
    writeFileSync(configPath, JSON.stringify({ stableId: "   " }));
    assert.throws(() => loadConfig(), /stableId.*must not be empty/);
  });
});

test("parses ask timeout env and rejects non-positive or non-integer values", () => {
  const had = Object.hasOwn(process.env, "PI_INTERCOM_ASK_TIMEOUT_MS");
  const previous = process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
  try {
    delete process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
    assert.equal(getAskTimeoutMs(), 600_000);
    process.env.PI_INTERCOM_ASK_TIMEOUT_MS = " 2500 ";
    assert.equal(getAskTimeoutMs(), 2500);
    for (const value of ["0", "-1", "1.5", "nope", "Infinity"]) {
      process.env.PI_INTERCOM_ASK_TIMEOUT_MS = value;
      assert.throws(() => getAskTimeoutMs(), /positive integer/);
    }
  } finally {
    if (had) process.env.PI_INTERCOM_ASK_TIMEOUT_MS = previous;
    else delete process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
  }
});
