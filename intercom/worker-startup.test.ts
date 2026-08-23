import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_RUNTIME_FILE_BYTES } from "./broker/safe-files.ts";
import { isManagedWorkerStartup } from "./worker-startup.ts";

function ownerPath(project: string, paneId: string): string {
  const safePaneId = paneId.replace(/[^A-Za-z0-9_.-]/g, "_");
  return join(project, ".pi", "runtime", `herdmesh-owner-${safePaneId}.json`);
}

function withPane(project: string, paneId: string, callback: () => void): void {
  const previous = process.env.HERDR_PANE_ID;
  process.env.HERDR_PANE_ID = paneId;
  try {
    callback();
  } finally {
    if (previous === undefined) delete process.env.HERDR_PANE_ID;
    else process.env.HERDR_PANE_ID = previous;
  }
}

test("managed-worker startup accepts a valid owner marker and ignores malformed markers", () => {
  const project = mkdtempSync(join(tmpdir(), "pi-herdmesh-worker-startup-"));
  const paneId = "pane/worker";
  const file = ownerPath(project, paneId);
  try {
    mkdirSync(join(project, ".pi", "runtime"), { recursive: true });
    withPane(project, paneId, () => {
      writeFileSync(file, JSON.stringify({ managedWorker: true }));
      assert.equal(isManagedWorkerStartup(project), true);
      writeFileSync(file, "not json");
      assert.equal(isManagedWorkerStartup(project), false);
    });
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("managed-worker startup rejects oversized owner markers before parsing", () => {
  const project = mkdtempSync(join(tmpdir(), "pi-herdmesh-worker-startup-"));
  const paneId = "oversized";
  const file = ownerPath(project, paneId);
  try {
    mkdirSync(join(project, ".pi", "runtime"), { recursive: true });
    writeFileSync(file, Buffer.alloc(MAX_RUNTIME_FILE_BYTES + 1, 0x78));
    withPane(project, paneId, () => assert.equal(isManagedWorkerStartup(project), false));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("managed-worker startup rejects symlinked owner markers", { skip: process.platform === "win32" }, () => {
  const project = mkdtempSync(join(tmpdir(), "pi-herdmesh-worker-startup-"));
  const outside = mkdtempSync(join(tmpdir(), "pi-herdmesh-worker-startup-outside-"));
  const paneId = "linked";
  const file = ownerPath(project, paneId);
  try {
    mkdirSync(join(project, ".pi", "runtime"), { recursive: true });
    const outsideFile = join(outside, "owner.json");
    writeFileSync(outsideFile, JSON.stringify({ managedWorker: true }));
    symlinkSync(outsideFile, file);
    withPane(project, paneId, () => assert.equal(isManagedWorkerStartup(project), false));
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
