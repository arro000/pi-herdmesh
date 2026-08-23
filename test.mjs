import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProfile, profileNames } from "./herdmesh/profiles.ts";
import { MAX_REGISTRY_ENTRIES, REGISTRY_SCHEMA_VERSION, migrateRegistry, patchAgent, readRegistry, releaseSend, removeAgent, reserveInterrupt, reserveSend, updateAgent, updateRegistry, writeRegistry, registryPath } from "./herdmesh/registry.ts";
import { activateOperation, correlatesOperation, createOperation, parseCompletionReport, terminalOperation } from "./herdmesh/lifecycle.ts";
import { clipUtf8, serializeModelText, utf8Bytes } from "./herdmesh/output-bounds.ts";

assert.equal(utf8Bytes("abc"), 3);
assert.equal(utf8Bytes("😀"), 4);
assert.equal(clipUtf8("😀😀", 5, "!"), "😀!");
assert.equal(utf8Bytes(clipUtf8("éé", 4, "!")), 4);
assert.equal(clipUtf8("exact", 5, "!"), "exact");
assert.equal(serializeModelText({ value: "ok" }, 100), '{\n  "value": "ok"\n}');
assert.ok(utf8Bytes(serializeModelText({ value: "😀".repeat(100) }, 20)) <= 20);

// Keep the published skill discoverable, compact, and operationally complete.
const packageRoot = path.dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
assert.ok(Array.isArray(packageJson.pi?.skills), "package must declare skill discovery");
assert.ok(packageJson.pi.skills.includes("./skills"), "package skill path must be ./skills");
const skillEntry = packageJson.pi.skills.find((entry) => entry === "./skills");
const skillsRoot = path.resolve(packageRoot, skillEntry);
assert.equal(path.relative(packageRoot, skillsRoot), "skills");
const skillPath = path.join(skillsRoot, "herdmesh", "SKILL.md");
assert.ok(fs.statSync(skillPath).isFile(), "herdmesh skill must exist at its discovered path");
const skill = fs.readFileSync(skillPath, "utf8");
assert.ok(Buffer.byteLength(skill, "utf8") <= 5_000, "skill must be <= 5,000 UTF-8 bytes");
const frontmatter = skill.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
assert.ok(frontmatter, "skill frontmatter is required");
const frontmatterFields = Object.fromEntries(frontmatter.split(/\r?\n/).map((line) => {
  const separator = line.indexOf(":");
  return [line.slice(0, separator), line.slice(separator + 1).trim()];
}));
assert.equal(frontmatterFields.name, "herdmesh");
assert.ok(frontmatterFields.description, "skill description is required");
assert.ok(frontmatterFields.description.length <= 180, "trigger description must be <= 180 chars");
assert.match(skill, /Herd inputs max 32,000 characters/);
assert.match(skill, /Intercom message max 32 KiB UTF-8/);
assert.match(skill, /inbound model context max 16 KiB UTF-8,\s+including envelope \+ payload/);
for (const token of [
  "herd_manage", "herd_spawn", "herd_report", "herd_send", "herd_ask", "herd_wait",
  "herd_result", "herd_peek", "herd_list", "herd_resume", "herd_interrupt", "herd_close",
  "list", "list-cwd", "send", "ask", "reply", "pending", "status", "cancel",
]) assert.ok(skill.includes(token), `skill must document ${token}`);

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-"));
const agents = [{ id: "a1", name: "backend-worker", role: "backend", paneId: "w1:p2", cwd, state: "working", persistent: true, createdAt: new Date().toISOString() }];
writeRegistry(cwd, agents);
assert.equal(registryPath(cwd), path.join(cwd, ".pi", "runtime", "herdr-agents.json"));
assert.deepEqual(readRegistry(cwd), agents);
assert.equal(JSON.parse(fs.readFileSync(registryPath(cwd), "utf8")).schemaVersion, REGISTRY_SCHEMA_VERSION);
// 0.2.x arrays and versioned legacy envelopes upgrade explicitly, with a
// backup retained for recovery.
fs.writeFileSync(registryPath(cwd), JSON.stringify(agents));
assert.deepEqual(readRegistry(cwd), agents);
migrateRegistry(cwd);
assert.equal(JSON.parse(fs.readFileSync(registryPath(cwd), "utf8")).schemaVersion, REGISTRY_SCHEMA_VERSION);
assert.ok(fs.existsSync(`${registryPath(cwd)}.bak`));
fs.writeFileSync(registryPath(cwd), JSON.stringify({ schemaVersion: 0, agents }));
assert.deepEqual(readRegistry(cwd), agents, "older schema envelopes remain readable");
migrateRegistry(cwd);
assert.equal(JSON.parse(fs.readFileSync(registryPath(cwd), "utf8")).schemaVersion, REGISTRY_SCHEMA_VERSION);
fs.writeFileSync(registryPath(cwd), JSON.stringify({ schemaVersion: REGISTRY_SCHEMA_VERSION + 99, agents }));
assert.deepEqual(readRegistry(cwd), []);
assert.throws(() => writeRegistry(cwd, agents), /Unsupported registry schema version/);
assert.match(fs.readFileSync(registryPath(cwd), "utf8"), /schemaVersion/);
// Restore a supported registry for the remaining lifecycle assertions.
fs.writeFileSync(registryPath(cwd), JSON.stringify(agents));
writeRegistry(cwd, agents);
const registryRows = Array.from({ length: MAX_REGISTRY_ENTRIES + 20 }, (_, index) => ({
  ...agents[0], id: `row-${index}`, name: `row-${index}`, state: index === 0 ? "working" : "idle",
  updatedAt: new Date(Date.now() - index * 1_000).toISOString(),
}));
writeRegistry(cwd, registryRows);
assert.ok(readRegistry(cwd).length <= MAX_REGISTRY_ENTRIES);
assert.ok(readRegistry(cwd).some((agent) => agent.id === "row-0"), "active registry rows must survive terminal pruning");
updateRegistry(cwd, (current) => current.map((agent) => ({ ...agent, state: "idle" })));
assert.equal(readRegistry(cwd)[0].state, "idle");
assert.equal(fs.statSync(registryPath(cwd)).mode & 0o777, 0o600);
assert.equal(fs.statSync(path.join(cwd, ".pi", "runtime")).mode & 0o777, 0o700);
// Existing runtime directories are repaired instead of retaining a permissive
// mode from a previous run.
if (process.platform !== "win32") {
  fs.chmodSync(path.join(cwd, ".pi", "runtime"), 0o755);
  writeRegistry(cwd, agents);
  assert.equal(fs.statSync(path.join(cwd, ".pi", "runtime")).mode & 0o777, 0o700);
}
const lockPath = `${registryPath(cwd)}.lock`;
const oldLockTime = new Date(Date.now() - 31_000);
fs.writeFileSync(lockPath, JSON.stringify({ token: "live-owner", pid: process.pid }));
fs.utimesSync(lockPath, oldLockTime, oldLockTime);
assert.throws(() => writeRegistry(cwd, agents), /registry is busy/);
assert.equal(fs.existsSync(lockPath), true);
fs.unlinkSync(lockPath);
fs.writeFileSync(lockPath, JSON.stringify({ token: "dead-owner", pid: 2_147_483_647 }));
fs.utimesSync(lockPath, oldLockTime, oldLockTime);
writeRegistry(cwd, agents);
assert.equal(fs.existsSync(lockPath), false);
assert.deepEqual(readRegistry(path.join(cwd, "missing")), []);
fs.writeFileSync(registryPath(cwd), "not json");
assert.deepEqual(readRegistry(cwd), agents, "a corrupt registry recovers from its preserved backup");
// A corrupt target is recovered by the next atomic replacement, without
// changing the registry's legacy pretty-printed representation.
writeRegistry(cwd, agents);
assert.deepEqual(readRegistry(cwd), agents);
assert.equal(fs.readdirSync(path.dirname(registryPath(cwd))).some((name) => name.endsWith(".tmp")), false);
fs.writeFileSync(registryPath(cwd), JSON.stringify([agents[0], { id: "invalid" }]));
assert.deepEqual(readRegistry(cwd), agents);

const operation = createOperation("spawn", "Implement lifecycle");
assert.match(operation.operationId, /^[0-9a-f-]{36}$/i);
assert.equal(operation.kind, "spawn");
assert.equal(operation.prompt, "Implement lifecycle");
assert.equal(operation.task, undefined, "new operations do not duplicate prompt in the legacy task alias");
assert.equal(operation.status, "active");
const ask = createOperation("ask", "Clarify the change");
assert.equal(ask.kind, "ask");
const activated = activateOperation(operation, 5_000, "2026-01-01T00:00:00.000Z");
assert.equal(activated.operationId, operation.operationId);
assert.equal(activated.deadlineAt, "2026-01-01T00:00:05.000Z");
writeRegistry(cwd, [{ ...agents[0], activeOperation: operation }]);
assert.equal(readRegistry(cwd)[0].activeOperation.operationId, operation.operationId);
// Generation-conditional registry primitives reject stale terminal writes and
// cleanup after a replacement has won the lock.
const replacement = createOperation("resume", "replacement");
writeRegistry(cwd, [{ ...agents[0], state: "working", activeOperation: replacement }]);
assert.equal(patchAgent(cwd, "a1", {
  operationId: operation.operationId, operationStatus: "active", name: agents[0].name, paneId: agents[0].paneId,
}, { state: "failed" }), undefined);
assert.equal(removeAgent(cwd, "a1", {
  operationId: operation.operationId, operationStatus: "active", name: agents[0].name, paneId: agents[0].paneId,
}), false);
assert.equal(updateAgent(cwd, "a1", {
  operationId: replacement.operationId, operationStatus: "active", interruptReservation: null,
}, (entry) => ({ ...entry, interruptReservation: "cas" }))?.interruptReservation, "cas");
assert.equal(removeAgent(cwd, "a1", { operationId: replacement.operationId, operationStatus: "active", interruptReservation: null }), false);
assert.equal(readRegistry(cwd)[0].activeOperation.operationId, replacement.operationId);
// A stale missing-pane reconciliation must lose to an interrupt reservation,
// and a steering reservation must likewise block interrupt/close ownership.
const active = { ...agents[0], state: "working", activeOperation: replacement, interruptReservation: undefined, sendReservation: undefined };
// Deferred peerGroup rows are intentionally inert until the readiness barrier
// launches their initial task; no control reservation may make them reachable.
writeRegistry(cwd, [{ ...active, state: "starting" }]);
assert.equal(reserveSend(cwd, "a1", replacement.operationId, "send:starting"), undefined);
assert.equal(reserveInterrupt(cwd, "a1", replacement.operationId), undefined);
writeRegistry(cwd, [active]);
const interruptOwned = reserveInterrupt(cwd, "a1", replacement.operationId);
assert.equal(interruptOwned?.interruptReservation, replacement.operationId);
assert.equal(patchAgent(cwd, "a1", {
  operationId: replacement.operationId, operationStatus: "active", interruptReservation: null, sendReservation: null,
}, { state: "failed" }), undefined, "stale reconciliation cannot overwrite interrupt ownership");
writeRegistry(cwd, [{ ...active }]);
const sendOwned = reserveSend(cwd, "a1", replacement.operationId, "send:test");
assert.equal(sendOwned?.sendReservation, "send:test");
assert.equal(reserveInterrupt(cwd, "a1", replacement.operationId), undefined, "interrupt cannot race active steering delivery");
assert.equal(updateAgent(cwd, "a1", {
  operationId: replacement.operationId, operationStatus: "active", interruptReservation: null, sendReservation: null,
}, (entry) => ({ ...entry, state: "closing" })), undefined, "close CAS cannot race active steering delivery");
assert.equal(releaseSend(cwd, "a1", replacement.operationId, "send:test")?.sendReservation, undefined);
const structured = parseCompletionReport(JSON.stringify({ outcome: "completed", files: ["index.ts"], checks: ["npm test"], risks: ["none"] }));
assert.deepEqual(structured, { outcome: "completed", files: ["index.ts"], checks: ["npm test"], risks: ["none"], raw: JSON.stringify({ outcome: "completed", files: ["index.ts"], checks: ["npm test"], risks: ["none"] }) });
const labelled = parseCompletionReport("outcome: blocked\nfiles:\n- types.ts\nchecks: npm test\nrisks: needs input");
assert.equal(labelled.outcome, "blocked");
assert.deepEqual(labelled.files, ["types.ts"]);
assert.deepEqual(labelled.checks, ["npm test"]);
assert.deepEqual(labelled.risks, ["needs input"]);
assert.equal(parseCompletionReport("### Outcome: completed\n### Files:\n- lifecycle.ts").files[0], "lifecycle.ts");
assert.equal(parseCompletionReport("The worker failed to compile").outcome, "failed");
assert.equal(parseCompletionReport("Esc interrupted the worker").outcome, "interrupted");
const bounded = parseCompletionReport(JSON.stringify({ outcome: "completed", files: Array(40).fill("f".repeat(600)) }) + "x".repeat(40_000));
assert.ok(Buffer.byteLength(bounded.raw, "utf8") <= 32 * 1024);
assert.equal(bounded.files.length, 32);
assert.ok(bounded.files.every((file) => Buffer.byteLength(file, "utf8") <= 512));
assert.equal(terminalOperation(operation, "completed").status, "completed");
assert.equal(correlatesOperation("a1", "working", operation.operationId, operation.operationId), true);
assert.equal(correlatesOperation("a1", "closing", operation.operationId, operation.operationId), false);
assert.equal(correlatesOperation("a1", "working", "replacement", operation.operationId), false);
assert.equal(correlatesOperation("a1", "working", undefined, undefined), false);

const project = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-profiles-"));
const piAgents = path.join(project, ".pi", "agents");
const standardAgents = path.join(project, ".agents", "agents");
fs.mkdirSync(piAgents, { recursive: true });
fs.mkdirSync(standardAgents, { recursive: true });
fs.writeFileSync(path.join(standardAgents, "scout.md"), "Fallback role");
fs.writeFileSync(path.join(piAgents, "scout.md"), "---\nmodel: test/model\nthinking: low\n---\nPrimary role");
fs.writeFileSync(path.join(standardAgents, "reviewer.md"), "Review role");
fs.writeFileSync(path.join(standardAgents, "invalid.md"), "---\nthinking: extreme\n---\nInvalid role");
fs.writeFileSync(path.join(standardAgents, "oversized.md"), "x".repeat(16 * 1024 + 1));
const nested = path.join(project, "src", "nested");
fs.mkdirSync(nested, { recursive: true });
assert.deepEqual(profileNames(nested), ["invalid", "oversized", "reviewer", "scout"]);
const scout = loadProfile(nested, "scout");
assert.equal(scout?.prompt, "[ROLE: scout]\nPrimary role\n\n");
assert.deepEqual(scout?.args, ["--model", "test/model", "--thinking", "low"]);
assert.throws(() => loadProfile(nested, "../scout"), /Invalid agent profile name/);
assert.throws(() => loadProfile(nested, "default"), /Available profiles: invalid, oversized, reviewer, scout.*Omit agent to use Pi defaults.*no implicit 'default'/);
assert.throws(() => loadProfile(nested, "invalid"), /Invalid thinking level/);
assert.throws(() => loadProfile(nested, "oversized"), /exceeds 16 KB/);
if (process.platform !== "win32") {
  const outsideProfiles = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-outside-profiles-"));
  fs.writeFileSync(path.join(outsideProfiles, "escape.md"), "must not be discovered");
  const symlinkProject = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-profile-link-"));
  fs.mkdirSync(path.join(symlinkProject, ".pi"), { recursive: true });
  fs.symlinkSync(outsideProfiles, path.join(symlinkProject, ".pi", "agents"), "dir");
  assert.deepEqual(profileNames(symlinkProject), [], "profile roots must not follow symlinks outside the project");
  assert.throws(() => loadProfile(symlinkProject, "escape"), /Unknown agent profile/);

  const registryLinkProject = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-registry-link-"));
  const outsideRuntime = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-registry-outside-"));
  fs.mkdirSync(path.join(registryLinkProject, ".pi"), { recursive: true });
  fs.symlinkSync(outsideRuntime, path.join(registryLinkProject, ".pi", "runtime"), "dir");
  assert.throws(() => writeRegistry(registryLinkProject, agents), /Refusing to use non-private runtime directory/);
  assert.equal(fs.existsSync(path.join(outsideRuntime, "herdr-agents.json")), false, "registry writes must not follow runtime symlinks");

  const registryFileLink = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-registry-file-link-"));
  fs.mkdirSync(path.join(registryFileLink, ".pi", "runtime"), { recursive: true });
  const outsideRegistry = path.join(outsideRuntime, "outside-agents.json");
  fs.writeFileSync(outsideRegistry, "[]");
  fs.symlinkSync(outsideRegistry, registryPath(registryFileLink));
  assert.throws(() => readRegistry(registryFileLink), /symlink/);
  assert.throws(() => writeRegistry(registryFileLink, agents), /symlink/);
  assert.equal(fs.readFileSync(outsideRegistry, "utf8"), "[]", "registry reads/writes must not follow file symlinks");
}
console.log("pi-herdmesh tests: ok");
// Keep model-free lifecycle soak checks in the ordinary CI test command without
// adding a package script. HERDMESH_SOAK_ITERATIONS opts into a longer run.
await import("./soak-fault.test.mjs");
