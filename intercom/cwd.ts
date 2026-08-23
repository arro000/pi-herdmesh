import { resolve } from "node:path";
import { realpathSync } from "node:fs";

// Normalize a cwd for same-directory comparison. A raw string match ("a === b")
// hides genuine same-directory peers when two cwd strings differ only by a
// trailing slash, a "."/".." segment, or a symlink (e.g. macOS /tmp <->
// /private/tmp). resolve() collapses the lexical variants; realpathSync()
// collapses symlinks (best-effort: falls back to the resolved path if the
// directory no longer exists). Memoized — repeat comparisons are free after
// warmup. CWD values come from session registration and tool input. Keep the
// hot-path memoization, but do not retain an unbounded set of values over a
// long-lived broker/extension process as sessions and target paths churn.
const MAX_NORMALIZE_CACHE_ENTRIES = 1024;
const normalizeCache = new Map<string, string>();

export function normalizeCwd(cwd: string): string {
  const cached = normalizeCache.get(cwd);
  if (cached !== undefined) {
    // Refresh hot entries while retaining a hard bound on total keys.
    normalizeCache.delete(cwd);
    normalizeCache.set(cwd, cached);
    return cached;
  }
  const resolved = resolve(cwd);
  let normalized: string;
  try {
    normalized = realpathSync(resolved);
  } catch {
    normalized = resolved;
  }
  if (normalizeCache.size >= MAX_NORMALIZE_CACHE_ENTRIES) {
    const oldest = normalizeCache.keys().next().value;
    if (typeof oldest === "string") normalizeCache.delete(oldest);
  }
  normalizeCache.set(cwd, normalized);
  return normalized;
}

export function sameCwd(a: string, b: string): boolean {
  return normalizeCwd(a) === normalizeCwd(b);
}
