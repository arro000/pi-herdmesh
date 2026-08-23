import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { atomicWriteFile, MAX_RUNTIME_FILE_BYTES, readRegularFile, safeUnlinkRegularFile, withFileLock } from "./herdmesh/durable-store.ts";

test("atomicWriteFile replaces an existing file and leaves no temporary files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-durable-"));
  const file = path.join(root, "state.json");
  try {
    fs.writeFileSync(file, "old");
    atomicWriteFile(file, "new");
    assert.equal(fs.readFileSync(file, "utf8"), "new");
    assert.deepEqual(fs.readdirSync(root), ["state.json"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("atomicWriteFile uses the Windows replacement path and skips chmod", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-durable-"));
  const file = path.join(root, "state.json");
  try {
    fs.writeFileSync(file, "old", { mode: 0o644 });
    atomicWriteFile(file, "new", { mode: 0o644, chmodAfterRename: true, platform: "win32" });
    assert.equal(fs.readFileSync(file, "utf8"), "new");
    // On a Unix host this also proves the Windows path did not call chmod on
    // the renamed file (the mode supplied at creation is retained).
    assert.equal(fs.statSync(file).mode & 0o777, 0o644);
    assert.deepEqual(fs.readdirSync(root), ["state.json"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("readRegularFile rejects oversized files before unbounded allocation", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-durable-"));
  const file = path.join(root, "state.json");
  try {
    fs.writeFileSync(file, Buffer.alloc(MAX_RUNTIME_FILE_BYTES + 1, 0x78));
    assert.throws(() => readRegularFile(file), /oversized runtime file/);
    fs.writeFileSync(file, "ok");
    assert.equal(readRegularFile(file), "ok");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runtime file operations reject symlinks without touching their targets", { skip: process.platform === "win32" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-durable-"));
  const outside = path.join(root, "outside.json");
  const file = path.join(root, "state.json");
  const lock = `${file}.lock`;
  try {
    fs.writeFileSync(outside, "outside");
    fs.symlinkSync(outside, file);
    assert.throws(() => readRegularFile(file), /symlink/);
    assert.throws(() => atomicWriteFile(file, "changed"), /symlink/);
    safeUnlinkRegularFile(file);
    assert.equal(fs.existsSync(file), true, "ownership cleanup must not remove a symlink");
    fs.unlinkSync(file);
    fs.symlinkSync(outside, lock);
    assert.throws(() => withFileLock(file, () => undefined, { busyMessage: "busy" }), /symlink/);
    assert.equal(fs.readFileSync(outside, "utf8"), "outside");
    const directoryTarget = path.join(root, "directory-target");
    fs.mkdirSync(directoryTarget);
    assert.throws(() => readRegularFile(directoryTarget), /non-regular/);
    assert.throws(() => atomicWriteFile(directoryTarget, "nope"), /non-regular/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("read helpers reject a symlinked project .pi parent before opening the file", { skip: process.platform === "win32" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-durable-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-outside-"));
  try {
    fs.mkdirSync(path.join(outside, "runtime"));
    fs.writeFileSync(path.join(outside, "runtime", "state.json"), "outside");
    fs.symlinkSync(outside, path.join(root, ".pi"), "dir");
    assert.throws(() => readRegularFile(path.join(root, ".pi", "runtime", "state.json")), /symlink|non-private runtime directory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("safe owner cleanup rejects a symlinked runtime parent without deleting outside", { skip: process.platform === "win32" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-durable-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-outside-"));
  const runtime = path.join(root, ".pi", "runtime");
  const owner = path.join(runtime, "owner.json");
  const outsideOwner = path.join(outside, "owner.json");
  try {
    fs.mkdirSync(path.join(root, ".pi"));
    fs.writeFileSync(outsideOwner, "outside owner");
    fs.symlinkSync(outside, runtime, "dir");

    assert.throws(() => safeUnlinkRegularFile(owner), /symlink|non-private runtime directory/);
    assert.equal(fs.readFileSync(outsideOwner, "utf8"), "outside owner");
    assert.equal(fs.existsSync(runtime), true, "cleanup must not remove the runtime symlink");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("withFileLock releases the lock when the operation throws", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-herdmesh-durable-"));
  const file = path.join(root, "state.json");
  try {
    assert.throws(
      () => withFileLock(file, () => { throw new Error("boom"); }, { busyMessage: "busy" }),
      /boom/,
    );
    assert.equal(fs.existsSync(`${file}.lock`), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
