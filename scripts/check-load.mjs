import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";

const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "pi-herdmesh-load-"));
try {
  const { extensions, errors } = await discoverAndLoadExtensions([entry], dir, dir);
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, 1);
  const { tools } = extensions[0];

  const context = tools.get("herd_spawn").definition.parameters.properties.context;
  assert.equal(context.type, "string");
  assert.deepEqual(context.enum, ["fresh", "fork", "handoff"]);
  assert.equal(context.default, "fresh");

  const action = tools.get("intercom").definition.parameters.properties.action;
  assert.equal(action.type, "string");
  assert.ok(action.enum.includes("send"));
  console.log("Pi loaded Herdmesh and Intercom.");
} finally {
  await rm(dir, { recursive: true, force: true });
}
