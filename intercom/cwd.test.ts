import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeCwd, sameCwd } from "./cwd.ts";

test("normalizes lexical cwd variants", () => {
  const cwd = process.cwd();
  assert.equal(normalizeCwd(cwd), normalizeCwd(path.join(cwd, ".")));
  assert.equal(normalizeCwd(path.join(cwd, "x", "..")), normalizeCwd(cwd));
  assert.equal(sameCwd(cwd, `${cwd}${path.sep}`), true);
  assert.equal(sameCwd(cwd, path.dirname(cwd)), false);
});

test("resolves symlinked directories to the same cwd", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-cwd-"));
  const real = path.join(root, "real");
  const link = path.join(root, "link");
  try {
    // The target must exist for realpathSync to collapse the symlink.
    mkdirSync(real);
    symlinkSync(real, link, "dir");
    assert.equal(sameCwd(real, link), true);
    assert.equal(normalizeCwd(link), normalizeCwd(real));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("falls back to resolved paths for missing directories", () => {
  const missing = path.join(tmpdir(), "pi-intercom-does-not-exist", "..", "missing");
  assert.equal(normalizeCwd(missing), path.resolve(missing));
  assert.equal(sameCwd(missing, path.resolve(missing)), true);
  assert.equal(sameCwd(missing, path.join(path.dirname(missing), "other")), false);
});
