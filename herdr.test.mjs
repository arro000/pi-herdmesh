import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { herdr, resultValue } from "./herdmesh/herdr.ts";

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-herdr-mock-"));
const mockPath = path.join(fixtureDir, "herdr");
const mockSource = `#!${process.execPath}
const mode = process.argv[2];
if (mode === "json") {
  process.stdout.write(JSON.stringify({ id: "request-1", result: { ok: true, emoji: "😀" } }));
} else if (mode === "bare") {
  process.stdout.write(JSON.stringify("bare value"));
} else if (mode === "args") {
  process.stdout.write(JSON.stringify(process.argv.slice(3)));
} else if (mode === "invalid") {
  process.stdout.write("  not valid JSON\\n");
} else if (mode === "error-json") {
  process.stderr.write(JSON.stringify({ error: { message: "structured failure" } }));
  process.exitCode = 17;
} else if (mode === "error-plain") {
  process.stderr.write("plain failure\\n");
  process.exitCode = 19;
} else if (mode === "sleep") {
  setTimeout(() => {}, 10_000);
} else {
  process.stderr.write("unknown mock mode");
  process.exitCode = 2;
}
`;
fs.writeFileSync(mockPath, mockSource, { mode: 0o755 });

const originalPath = process.env.PATH;
before(() => {
  process.env.PATH = `${fixtureDir}${path.delimiter}${originalPath ?? ""}`;
});
after(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  fs.rmSync(fixtureDir, { recursive: true, force: true });
});

test("decodes successful JSON responses and preserves safe argument boundaries", async () => {
  const decoded = await herdr(["json", "--request", "value with spaces"]);
  assert.deepEqual(decoded, { id: "request-1", result: { ok: true, emoji: "😀" } });

  const argumentsWithShellSyntax = ["args", "literal; echo should-not-run", "$(not-a-command)", "quote'\"value"];
  assert.deepEqual(await herdr(argumentsWithShellSyntax), argumentsWithShellSyntax.slice(1));
});

test("returns trimmed plain text for successful invalid JSON", async () => {
  assert.equal(await herdr(["invalid"]), "not valid JSON");
  assert.equal(await herdr(["bare"]), "bare value");
});

test("extracts structured diagnostics and falls back to stderr for process failures", async () => {
  await assert.rejects(herdr(["error-json"]), (error) => {
    assert.equal(error.message, "structured failure");
    return true;
  });
  await assert.rejects(herdr(["error-plain"]), (error) => {
    assert.equal(error.message, "plain failure");
    return true;
  });
});

test("maps aborted executions to a stable error", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(herdr(["sleep"], { signal: controller.signal }), /Operation aborted/);
});

test("unwraps envelope result values while accepting bare values", () => {
  assert.deepEqual(resultValue({ id: "request-1", result: { ok: true } }), { ok: true });
  assert.equal(resultValue("bare"), "bare");
  assert.equal(resultValue(null), null);
});
