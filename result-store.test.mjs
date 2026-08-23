import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commitResult, findResult, migrateResultStore, readResults, RESULT_STORE_SCHEMA_VERSION, resultStorePath, transitionDelivery } from "./herdmesh/result-store.ts";

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "herd-results-"));
const operation = { operationId: "op-1", kind: "spawn", prompt: "x", task: "x", startedAt: new Date().toISOString(), status: "completed" };
const base = { operationId: "op-1", agentId: "a", agentName: "worker", paneId: "p", operation, outcome: "completed", report: { outcome: "completed", files: [], checks: [], risks: [], raw: "" } };
assert.deepEqual(readResults(cwd), []);
fs.mkdirSync(path.dirname(resultStorePath(cwd)), { recursive: true });
fs.writeFileSync(resultStorePath(cwd), "corrupt");
assert.deepEqual(readResults(cwd), []);
const expired = { ...base, operationId: "expired", operation: { ...operation, operationId: "expired" }, expiresAt: new Date(Date.now() - 1000).toISOString() };
fs.writeFileSync(resultStorePath(cwd), JSON.stringify({ version: 1, results: [expired] }));
assert.deepEqual(readResults(cwd), []);
assert.deepEqual(JSON.parse(fs.readFileSync(resultStorePath(cwd), "utf8")).results, [], "expired results are compacted durably on read");
assert.equal(findResult(cwd, "expired"), undefined);
const malformedLock = `${resultStorePath(cwd)}.lock`;
fs.writeFileSync(malformedLock, "malformed");
const staleTime = new Date(Date.now() - 31_000);
fs.utimesSync(malformedLock, staleTime, staleTime);
const first = commitResult(cwd, base);
assert.equal(JSON.parse(fs.readFileSync(resultStorePath(cwd), "utf8")).schemaVersion, RESULT_STORE_SCHEMA_VERSION);
assert.equal(fs.existsSync(malformedLock), false);
assert.equal(commitResult(cwd, { ...base, agentName: "changed" }).agentName, first.agentName);
assert.equal(fs.statSync(resultStorePath(cwd)).mode & 0o777, 0o600);
assert.equal(fs.statSync(path.join(cwd, ".pi", "runtime")).mode & 0o777, 0o700);
if (process.platform !== "win32") {
  fs.chmodSync(path.join(cwd, ".pi", "runtime"), 0o755);
  transitionDelivery(cwd, "op-1", "pending", "pending");
  assert.equal(fs.statSync(path.join(cwd, ".pi", "runtime")).mode & 0o777, 0o700);
}
assert.equal(fs.readdirSync(path.dirname(resultStorePath(cwd))).some((name) => name.endsWith(".tmp")), false);
// A stale lock owned by a live process is contention, not recovery: it must
// remain in place and preserve the result-store busy timeout.
fs.writeFileSync(malformedLock, JSON.stringify({ token: "live-owner", pid: process.pid }));
fs.utimesSync(malformedLock, staleTime, staleTime);
assert.throws(() => commitResult(cwd, { ...base, operationId: "contended", operation: { ...operation, operationId: "contended" } }), /result store is busy/);
assert.equal(fs.existsSync(malformedLock), true);
fs.unlinkSync(malformedLock);
assert.equal(findResult(cwd, "op-1").operationId, "op-1");
// A valid read should consume the bounded durable file only once; compaction
// metadata comes from the same parse rather than a redundant second read.
const originalReadSync = fs.readSync;
let durableReads = 0;
fs.readSync = (...args) => { durableReads++; return originalReadSync(...args); };
try {
  readResults(cwd);
  // One data read plus one EOF probe, rather than two full file passes.
  assert.equal(durableReads, 2);
} finally {
  fs.readSync = originalReadSync;
}
// Legacy arrays and the 0.2.x `version` envelope remain readable and are
// explicitly migrated with a durable backup.
const legacyCwd = fs.mkdtempSync(path.join(os.tmpdir(), "herd-results-legacy-"));
fs.mkdirSync(path.dirname(resultStorePath(legacyCwd)), { recursive: true });
fs.writeFileSync(resultStorePath(legacyCwd), JSON.stringify({ version: 1, results: [first] }));
assert.equal(readResults(legacyCwd)[0].operationId, "op-1");
migrateResultStore(legacyCwd);
assert.equal(JSON.parse(fs.readFileSync(resultStorePath(legacyCwd), "utf8")).schemaVersion, RESULT_STORE_SCHEMA_VERSION);
assert.ok(fs.existsSync(`${resultStorePath(legacyCwd)}.bak`));
fs.writeFileSync(resultStorePath(legacyCwd), "truncated");
assert.equal(readResults(legacyCwd)[0].operationId, "op-1", "corrupt primary recovers valid backup results");
fs.writeFileSync(resultStorePath(legacyCwd), JSON.stringify({ schemaVersion: 0, results: [first] }));
assert.equal(readResults(legacyCwd)[0].operationId, "op-1", "older schema envelopes remain readable");
migrateResultStore(legacyCwd);
assert.equal(JSON.parse(fs.readFileSync(resultStorePath(legacyCwd), "utf8")).schemaVersion, RESULT_STORE_SCHEMA_VERSION);
const futureCwd = fs.mkdtempSync(path.join(os.tmpdir(), "herd-results-future-"));
fs.mkdirSync(path.dirname(resultStorePath(futureCwd)), { recursive: true });
const future = JSON.stringify({ schemaVersion: RESULT_STORE_SCHEMA_VERSION + 99, results: [first] });
fs.writeFileSync(resultStorePath(futureCwd), future);
assert.deepEqual(readResults(futureCwd), []);
assert.throws(() => commitResult(futureCwd, { ...base, operationId: "future-write" }), /Unsupported result store schema version/);
assert.equal(fs.readFileSync(resultStorePath(futureCwd), "utf8"), future, "future schemas are never overwritten");
const prefixedId = "abcdef12-1111-4111-8111-111111111111";
commitResult(cwd, { ...base, operationId: prefixedId, operation: { ...operation, operationId: prefixedId }, agentId: "prefix-a", agentName: "prefix-worker", paneId: "prefix-pane" });
assert.equal(findResult(cwd, "abcdef12").operationId, prefixedId);
const ambiguousId = "abcdef12-2222-4222-8222-222222222222";
commitResult(cwd, { ...base, operationId: ambiguousId, operation: { ...operation, operationId: ambiguousId }, agentId: "prefix-b", agentName: "other-worker", paneId: "other-pane" });
assert.equal(findResult(cwd, "abcdef12"), undefined);
assert.equal(findResult(cwd, { paneId: "p" }).operationId, "op-1");
assert.equal(transitionDelivery(cwd, "op-1", "pending", "notified"), true);
assert.equal(transitionDelivery(cwd, "op-1", "pending", "wait-suppressed"), false);
assert.equal(readResults(cwd)[0].delivery, "notified");
for (let i = 0; i < 205; i++) commitResult(cwd, { ...base, operationId: `old-${i}`, completedAt: new Date(Date.now() - i * 1000).toISOString() });
assert.ok(readResults(cwd).length <= 200);
const largeCwd = fs.mkdtempSync(path.join(os.tmpdir(), "herd-results-large-"));
const raw = "x".repeat(300_000);
for (let i = 0; i < 5; i++) commitResult(largeCwd, { ...base, operationId: `large-${i}`, operation: { ...operation, operationId: `large-${i}` }, report: { ...base.report, raw } });
assert.ok(fs.statSync(resultStorePath(largeCwd)).size <= 1024 * 1024);
assert.ok(readResults(largeCwd).length < 5);
const oversizeCwd = fs.mkdtempSync(path.join(os.tmpdir(), "herd-results-oversize-"));
const oversizeInput = { ...base, operationId: "oversize-op", operation: { ...operation, operationId: "oversize-op" }, report: { ...base.report, raw: "z".repeat(1_100_000) } };
assert.throws(() => commitResult(oversizeCwd, oversizeInput), /too large to persist/);
assert.equal(findResult(oversizeCwd, "oversize-op"), undefined, "oversize commits fail explicitly instead of returning a ghost record");
if (process.platform !== "win32") {
  const linkedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "herd-results-link-"));
  const outsideRuntime = fs.mkdtempSync(path.join(os.tmpdir(), "herd-results-outside-"));
  fs.mkdirSync(path.join(linkedRoot, ".pi"), { recursive: true });
  fs.symlinkSync(outsideRuntime, path.join(linkedRoot, ".pi", "runtime"), "dir");
  assert.throws(() => commitResult(linkedRoot, { ...base, operationId: "symlink-op", operation: { ...operation, operationId: "symlink-op" } }), /Refusing to use non-private runtime directory/);
  assert.equal(fs.existsSync(path.join(outsideRuntime, "herdr-results.json")), false, "result writes must not follow runtime symlinks");

  const linkedFileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "herd-results-file-link-"));
  fs.mkdirSync(path.join(linkedFileRoot, ".pi", "runtime"), { recursive: true });
  const outsideFile = path.join(outsideRuntime, "outside-results.json");
  fs.writeFileSync(outsideFile, JSON.stringify({ version: 1, results: [] }));
  fs.symlinkSync(outsideFile, resultStorePath(linkedFileRoot));
  assert.throws(() => readResults(linkedFileRoot), /symlink/);
  assert.throws(() => commitResult(linkedFileRoot, { ...base, operationId: "symlink-file-op", operation: { ...operation, operationId: "symlink-file-op" } }), /symlink/);
  assert.equal(JSON.parse(fs.readFileSync(outsideFile, "utf8")).results.length, 0, "result reads/writes must not follow file symlinks");
}
console.log("result-store tests: ok");
