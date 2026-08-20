import { execFile } from "node:child_process";

export interface HerdrOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Execute Herdr without a shell and decode its JSON envelope. */
export async function herdr(args: string[], options: HerdrOptions = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(
      "herdr",
      args,
      {
        maxBuffer: 2 * 1024 * 1024,
        signal: options.signal,
        timeout: options.timeoutMs,
      },
      (error, stdout, stderr) => {
        if (error) {
          if (options.signal?.aborted) return reject(new Error("Operation aborted"));
          let message = stderr.trim() || error.message;
          try {
            const decoded = JSON.parse(stdout || stderr);
            message = decoded?.error?.message ?? message;
          } catch {
            // Herdr can also emit plain-text diagnostics.
          }
          return reject(new Error(message));
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve(stdout.trim());
        }
      },
    );
  });
}

/** Herdr JSON responses use { id, result }; text mode can return a bare value. */
export function resultValue<T = unknown>(value: unknown): T {
  return (value && typeof value === "object" && "result" in value
    ? (value as { result: T }).result
    : value) as T;
}
