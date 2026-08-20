import { randomUUID } from "node:crypto";
import { IntercomClient } from "./broker/client.ts";
import { spawnBrokerIfNeeded } from "./broker/spawn.ts";
import { loadConfig } from "./config.ts";
import type { Attachment, SessionInfo } from "./types.ts";

export interface TransientIntercomOptions {
  cwd?: string;
  model?: string;
  timeoutMs?: number;
}

export interface TransientSendOptions extends TransientIntercomOptions {
  attachments?: Attachment[];
  replyTo?: string;
}

export interface TransientSendResult {
  id: string;
  delivered: boolean;
  reason?: string;
}

async function withTransientClient<T>(
  options: TransientIntercomOptions,
  operation: (client: IntercomClient) => Promise<T>,
): Promise<T> {
  const config = loadConfig();
  if (!config.enabled) throw new Error("Intercom is disabled");
  await spawnBrokerIfNeeded(config.brokerCommand, config.brokerArgs);

  const client = new IntercomClient();
  // Avoid EventEmitter's special unhandled-error behavior while teardown is in progress.
  client.on("error", () => {});
  const now = Date.now();
  await client.connect({
    cwd: options.cwd ?? process.cwd(),
    model: options.model ?? "herdmesh-transient",
    pid: process.pid,
    startedAt: now,
    lastActivity: now,
    status: "transient",
  }, randomUUID());

  const timeoutMs = options.timeoutMs ?? 10_000;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation(client),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Transient intercom operation timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    await client.disconnect().catch(() => {});
  }
}

/** Send one protocol-compatible message without loading the interactive extension. */
export function sendTransient(
  to: string,
  text: string,
  options: TransientSendOptions = {},
): Promise<TransientSendResult> {
  if (!to.trim()) return Promise.reject(new Error("Intercom target must not be empty"));
  if (!text.trim()) return Promise.reject(new Error("Intercom message must not be empty"));
  return withTransientClient(options, (client) => client.send(to, {
    text,
    attachments: options.attachments,
    replyTo: options.replyTo,
  }));
}

/** Read the live roster through a short-lived compatible client. */
export function listTransient(options: TransientIntercomOptions = {}): Promise<SessionInfo[]> {
  return withTransientClient(options, (client) => client.listSessions({ timeoutMs: options.timeoutMs }));
}
