import { randomUUID } from "node:crypto";
import { IntercomClient } from "./broker/client.ts";
import { spawnBrokerIfNeeded } from "./broker/spawn.ts";
import { loadConfig } from "./config.ts";
import type { Attachment, DeliveryState, SessionInfo, SessionRegistration } from "./types.ts";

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
  deliveryState?: DeliveryState;
  reason?: string;
}

/** Identity-safe roster shape for Herdmesh peer-group readiness. */
export type TransientRosterEntry = SessionInfo & {
  connectedAt: number;
};

/** Minimal client surface used by short-lived operations. Kept injectable so
 * callers can test lifecycle behavior without starting a broker process. */
export interface TransientClientLike {
  on(event: "error", listener: () => void): unknown;
  connect(session: SessionRegistration, sessionId?: string): Promise<void>;
  disconnect(): Promise<void>;
  send(to: string, options: { text: string; attachments?: Attachment[]; replyTo?: string }): Promise<TransientSendResult>;
  listSessions(options?: { timeoutMs?: number }): Promise<SessionInfo[]>;
}

interface TransientDependencies {
  loadConfig: typeof loadConfig;
  spawnBrokerIfNeeded: typeof spawnBrokerIfNeeded;
  createClient: () => TransientClientLike;
  randomUUID: typeof randomUUID;
}

/**
 * Build transient operations against an immutable dependency snapshot.
 *
 * Keeping dependencies scoped to an API instance avoids a mutable module-global
 * test seam: production callers use the default instance below, while tests can
 * create isolated instances without changing shipped process-wide behavior.
 */
export function createTransientApi(
  dependencies: TransientDependencies = {
    loadConfig,
    spawnBrokerIfNeeded,
    createClient: () => new IntercomClient(),
    randomUUID,
  },
): Readonly<{
  sendTransient: (
    to: string,
    text: string,
    options?: TransientSendOptions,
  ) => Promise<TransientSendResult>;
  listTransient: (options?: TransientIntercomOptions) => Promise<TransientRosterEntry[]>;
}> {
  const scopedDependencies = Object.freeze({ ...dependencies });

  async function withTransientClient<T>(
    options: TransientIntercomOptions,
    operation: (client: TransientClientLike) => Promise<T>,
  ): Promise<T> {
    const config = scopedDependencies.loadConfig();
    if (!config.enabled) throw new Error("Intercom is disabled");
    await scopedDependencies.spawnBrokerIfNeeded(config.brokerCommand, config.brokerArgs);

    const client = scopedDependencies.createClient();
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
    }, scopedDependencies.randomUUID());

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
  function sendTransient(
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
  function listTransient(options: TransientIntercomOptions = {}): Promise<TransientRosterEntry[]> {
    return withTransientClient(options, async (client) => {
      const sessions = await client.listSessions({ timeoutMs: options.timeoutMs });
      // Older brokers omitted connectedAt. Keep transient callers compatible by
      // using startedAt as a conservative readiness floor; current brokers set
      // the broker-owned registration timestamp on every SessionInfo.
      return sessions.map((session) => ({
        ...session,
        connectedAt: session.connectedAt ?? session.startedAt,
      }));
    });
  }

  return Object.freeze({ sendTransient, listTransient });
}

const defaultTransientApi = createTransientApi();

/** Send one protocol-compatible message without loading the interactive extension. */
export const sendTransient = defaultTransientApi.sendTransient;

/** Read the live roster through a short-lived compatible client. */
export const listTransient = defaultTransientApi.listTransient;
