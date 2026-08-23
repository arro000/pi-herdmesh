import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { closeProjectPane, openProjectPane, resolveTargetInCwd, waitForProjectSession, type HerdrClient } from "./project-agent.ts";
import type { SessionInfo } from "./types.ts";

const session = (id: string, name: string, cwd = "/project"): SessionInfo => ({
  id, name, cwd, model: "test", pid: 1, startedAt: 1, lastActivity: 1,
});

test("cwd targeting rejects ambiguous, duplicate-name, and ID-prefix matches", () => {
  const sessions = [session("alpha-1111", "worker"), session("alpha-2222", "worker"), session("beta-3333", "other")];
  assert.throws(
    () => resolveTargetInCwd({ sessions, currentSessionId: "self", targetCwd: "/project" }),
    /Multiple intercom sessions.*Specify 'to'/,
  );
  assert.throws(
    () => resolveTargetInCwd({ sessions, currentSessionId: "self", targetCwd: "/project", to: "worker" }),
    /Multiple intercom sessions named "worker"/,
  );
  assert.throws(
    () => resolveTargetInCwd({ sessions, currentSessionId: "self", targetCwd: "/project", to: "alpha-" }),
    /match ID prefix/,
  );
  assert.equal(
    resolveTargetInCwd({ sessions, currentSessionId: "self", targetCwd: "/project", to: "alpha-1111" }).session?.id,
    "alpha-1111",
  );
  assert.equal(
    resolveTargetInCwd({ sessions, currentSessionId: "self", targetCwd: "/other", to: "alpha-1111" }).kind,
    "missing",
  );
});

test("project pane Herdr output stays bounded while retaining trailing JSON", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-intercom-project-output-"));
  const herdr = path.join(cwd, "fake-herdr");
  writeFileSync(herdr, `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'herdr 0.7.5\\n'
  exit 0
fi
case "$2" in
  split) node -e 'process.stdout.write("x".repeat(2 * 1024 * 1024)); process.stdout.write("\\n" + JSON.stringify({pane_id:"bounded-pane"}) + "\\n")' ;;
  *) printf '{}\\n' ;;
esac
`);
  chmodSync(herdr, 0o700);
  const previous = process.env.HERDR_BIN;
  process.env.HERDR_BIN = herdr;
  try {
    const launch = await openProjectPane({ cwd, focus: false });
    assert.equal(launch.paneId, "bounded-pane");
  } finally {
    if (previous === undefined) delete process.env.HERDR_BIN;
    else process.env.HERDR_BIN = previous;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("project pane launch is mockable and cleanup closes the pane without a GUI", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-intercom-project-agent-"));
  const calls: string[][] = [];
  const client: HerdrClient = {
    async run<T>(args: string[]) {
      calls.push(args);
      if (args[0] === "--version") return { ok: true, data: "herdr 0.7.5" } as any;
      if (args[1] === "split") return { ok: true, data: { pane_id: "pane-test" } } as any;
      return { ok: true, data: {} } as any;
    },
  };
  try {
    const launch = await openProjectPane({ cwd, focus: false, client });
    assert.deepEqual(launch, {
      paneId: "pane-test",
      projectRoot: cwd,
      command: "'pi'",
      herdrVersion: "herdr 0.7.5",
    });
    await closeProjectPane(launch);
    assert.deepEqual(calls.map((args) => args.slice(0, 2)), [
      ["--version"],
      ["pane", "split"],
      ["pane", "run"],
      ["pane", "close"],
    ]);
    await closeProjectPane(launch);
    assert.equal(calls.length, 4, "cleanup is idempotent");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("project-session readiness waits for a new matching session and honors abort", async () => {
  // Production polling timers are intentionally unref'ed; retain a test-only
  // reference while exercising the asynchronous readiness boundary.
  const keepAlive = setInterval(() => {}, 100);
  try {
    let polls = 0;
    const client = {
      async listSessions() {
        polls += 1;
        return polls === 1 ? [session("self", "self")] : [session("self", "self"), session("new", "worker")];
      },
    };
    const found = await waitForProjectSession(client, {
      projectRoot: "/project",
      currentSessionId: "self",
      beforeSessionIds: new Set(["self"]),
      pollMs: 1,
    });
    assert.equal(found.id, "new");

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      waitForProjectSession(client, {
        projectRoot: "/project",
        currentSessionId: "self",
        beforeSessionIds: new Set(["self", "new"]),
        signal: controller.signal,
        timeoutMs: 10,
      }),
      /Cancelled/,
    );
  } finally {
    clearInterval(keepAlive);
  }
});

test("project pane launch reports validation, unsupported, split, and start failures", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-intercom-project-errors-"));
  const run = async (responses: Record<string, any>, options: { signal?: AbortSignal } = {}) => {
    const calls: string[][] = [];
    const client: HerdrClient = {
      async run<T>(args: string[]) {
        calls.push(args);
        const response = responses[args.join(" ")] ?? { ok: true, data: {} };
        return response as any;
      },
    };
    let error: unknown;
    try { await openProjectPane({ cwd, client, ...options }); } catch (cause) { error = cause; }
    return { calls, error };
  };
  try {
    const unsupported = await run({ "--version": { ok: true, data: "herdr 0.7.4" } });
    assert.match(String((unsupported.error as Error).message), /HERDR_UNSUPPORTED_VERSION/);
    assert.deepEqual(unsupported.calls, [["--version"]]);

    const malformed = await run({ "--version": { ok: true, data: "herdr development" } });
    assert.match(String((malformed.error as Error).message), /VALIDATION_ERROR/);

    const splitFailed = await run({
      "--version": { ok: true, data: "herdr 0.7.5" },
      ["pane split --current --direction right --cwd " + cwd + " --focus"]: { ok: false, error: { code: "TIMEOUT", message: "split timed out" } },
    });
    assert.match(String((splitFailed.error as Error).message), /TIMEOUT.*split timed out/);

    const noPane = await run({ "--version": { ok: true, data: "herdr 0.7.5" } });
    assert.match(String((noPane.error as Error).message), /PANE_GONE.*no pane id/);

    const startFailed = await run({
      "--version": { ok: true, data: "herdr 0.7.5" },
      ["pane split --current --direction right --cwd " + cwd + " --focus"]: { ok: true, data: { paneId: "pane-start-fail" } },
      "pane run pane-start-fail 'pi'": { ok: false, error: { code: "PANE_GONE", message: "pane disappeared" } },
    });
    assert.match(String((startFailed.error as Error).message), /PANE_GONE.*pane disappeared/);
    assert.ok(startFailed.calls.some((args) => args[1] === "close"), "failed start closes the created pane");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("project pane validates filesystem targets and pre-aborted signals without spawning Herdr", async () => {
  const controller = new AbortController();
  controller.abort();
  const client: HerdrClient = {
    async run<T>(_args: string[], options?: { signal?: AbortSignal }) {
      assert.equal(options?.signal?.aborted, true);
      return { ok: false, error: { code: "TIMEOUT", message: "aborted" } } as any;
    },
  };
  await assert.rejects(openProjectPane({ cwd: "/path/that/does/not/exist", client }), /ENOENT|no such file/i);
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-intercom-project-abort-"));
  try {
    await assert.rejects(openProjectPane({ cwd, client, signal: controller.signal }), /Cancelled|TIMEOUT|aborted/i);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("targeted project readiness resolves names and rejects ambiguity, timeout, and list failures", async () => {
  const worker = session("worker-id", "Worker");
  const list = {
    async listSessions() { return [session("self", "self"), worker]; },
  };
  assert.equal((await waitForProjectSession(list, {
    projectRoot: "/project", currentSessionId: "self", beforeSessionIds: new Set(["self"]), to: "worker", pollMs: 1,
  })).id, "worker-id");
  // Production polling timers are intentionally unref'ed; retain a test-only
  // reference while exercising the timeout branch.
  const keepAlive = setInterval(() => {}, 100);
  let missing: unknown;
  try {
    missing = await assert.rejects(waitForProjectSession({
      async listSessions() { return [session("self", "self")]; },
    }, {
      projectRoot: "/project", currentSessionId: "self", beforeSessionIds: new Set(["self"]), to: "missing", timeoutMs: 3, pollMs: 1,
    }), /Timed out waiting/);
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(missing, undefined);
  await assert.rejects(waitForProjectSession({
    async listSessions() { throw new Error("broker unavailable"); },
  }, {
    projectRoot: "/project", currentSessionId: "self", beforeSessionIds: new Set(["self"]), timeoutMs: 10, pollMs: 1,
  }), /broker unavailable/);
});

test("target cwd resolution reports no candidate and resolves case-insensitive names and prefixes", () => {
  const sessions = [session("self", "self"), session("alpha-1111", "Worker", "/project"), session("other", "other", "/else")];
  assert.deepEqual(resolveTargetInCwd({ sessions, currentSessionId: "self", targetCwd: "/project" }), {
    kind: "found", session: sessions[1], targetCwd: "/project",
  });
  assert.equal(resolveTargetInCwd({ sessions, currentSessionId: "self", targetCwd: "/none" }).kind, "missing");
  assert.equal(resolveTargetInCwd({ sessions, currentSessionId: "self", targetCwd: "/project", to: "worker" }).session?.id, "alpha-1111");
  assert.equal(resolveTargetInCwd({ sessions, currentSessionId: "self", targetCwd: "/project", to: "alpha" }).session?.id, "alpha-1111");
  assert.equal(resolveTargetInCwd({ sessions, currentSessionId: "self", targetCwd: "/project", to: "unknown" }).kind, "missing");
});
