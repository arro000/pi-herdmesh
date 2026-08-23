import path from "node:path";
import { resultValue, type HerdrOptions } from "./herdr.js";
import type { PeerIdentity } from "./types.js";

export type HerdrRunner = (args: string[], options?: HerdrOptions) => Promise<unknown>;

export interface HerdmeshOptions {
  /** Herdr command runner; production defaults to the real CLI runner. */
  runner?: HerdrRunner;
  /** Injectable Intercom roster lookup for deterministic readiness tests. */
  listIntercom?: (cwd: string, timeoutMs: number) => Promise<PeerIdentity[]>;
  /** Missing-pane grace; production default is deliberately conservative (5s). */
  stalePaneGraceMs?: number;
}

export interface LiveAgent {
  agent?: string;
  name?: string;
  agent_status?: string;
  pane_id?: string;
  tab_id?: string;
  workspace_id?: string;
  state_change_seq?: number;
}

export async function listIntercomRoster(cwd: string, timeoutMs: number): Promise<PeerIdentity[]> {
  // Pi/jiti loads the vendored TypeScript module directly at runtime.
  const modulePath = "../intercom/transient.ts";
  const transient = await import(modulePath) as { listTransient(options: { cwd: string; timeoutMs: number }): Promise<PeerIdentity[]> };
  return transient.listTransient({ cwd, timeoutMs });
}

export async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;
  const concurrency = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 1, items.length || 1));
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      try { results[index] = { status: "fulfilled", value: await fn(items[index]!, index) }; }
      catch (reason) { results[index] = { status: "rejected", reason }; }
    }
  }));
  return results;
}

export function delayWithAbort(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("Operation aborted"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(1, milliseconds));
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("Operation aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const slug = (value: string, max = 32): string =>
  value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max) || "task";

export const matchesLive = (entry: LiveAgent, target: string): boolean =>
  entry.name === target || entry.agent === target || entry.pane_id === target;

export async function liveAgents(runner: HerdrRunner, signal?: AbortSignal): Promise<LiveAgent[]> {
  const value = resultValue<any>(await runner(["agent", "list"], { signal, timeoutMs: 15_000 }));
  return Array.isArray(value?.agents) ? value.agents : Array.isArray(value) ? value : [];
}

export const workerOwnerFile = (cwd: string, paneId: string): string =>
  path.join(cwd, ".pi", "runtime", `herdmesh-owner-${paneId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
export const operationMarker = (operationId: string): string => `[HERDMESH_OPERATION:${operationId}]`;
export const correlatedPrompt = (prompt: string, operationId: string): string => `${prompt}\n\n${operationMarker(operationId)}`;

export async function readAgent(runner: HerdrRunner, target: string, afterText?: string, lines = 20, signal?: AbortSignal): Promise<string> {
  const value = resultValue(await runner([
    "agent", "read", target, "--source", "recent-unwrapped", "--lines", String(Math.min(100, Math.max(1, lines))),
  ], { signal, timeoutMs: 15_000 }));
  let raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (afterText) {
    const marker = raw.lastIndexOf(afterText);
    if (marker >= 0) raw = raw.slice(marker + afterText.length);
  }
  const outputLines = raw.split("\n");
  const border = outputLines.findIndex((line) => /^─{20,}$/u.test(line.trim()));
  return (border >= 0 ? outputLines.slice(0, border) : outputLines)
    .slice(-Math.min(100, Math.max(1, lines))).join("\n").trim();
}

export async function closeChild(runner: HerdrRunner, name: string, paneId: string): Promise<void> {
  try {
    await runner(["agent", "prompt", name, "/exit"], { timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 750));
  } catch {
    try { await runner(["agent", "send-keys", name, "ctrl+c"], { timeoutMs: 5_000 }); } catch { /* already gone */ }
  }
  try { await runner(["pane", "close", paneId], { timeoutMs: 10_000 }); } catch { /* already closed */ }
}
