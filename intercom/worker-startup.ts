import { resolve as resolvePath } from "node:path";
import { readRuntimeFile } from "./broker/safe-files.ts";

/**
 * Detect a Herdr-managed worker without trusting an unbounded or symlinked
 * runtime marker. Missing, malformed, oversized, and unsafe markers all mean
 * ordinary interactive startup.
 */
export function isManagedWorkerStartup(cwd: string): boolean {
  const paneId = process.env.HERDR_PANE_ID?.trim();
  if (!paneId) return false;
  const safePaneId = paneId.replace(/[^A-Za-z0-9_.-]/g, "_");
  const ownerPath = resolvePath(cwd, ".pi", "runtime", `herdmesh-owner-${safePaneId}.json`);
  try {
    const marker = JSON.parse(readRuntimeFile(ownerPath)) as { managedWorker?: unknown };
    return marker.managedWorker === true;
  } catch {
    return false;
  }
}
