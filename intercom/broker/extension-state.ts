import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ensureRuntimeDirectory, isUnsafeRuntimePath, readRuntimeFile, removeRuntimeFile, writeRuntimeFile } from "./safe-files.ts";

const MAX_STATE_BYTES = 64 * 1024;
/** Maximum number of namespace states retained in the in-process cache. */
export const MAX_CACHED_EXTENSION_STATES = 256;
/** Idle cache entries are reloaded from the durable envelope after this period. */
export const EXTENSION_STATE_CACHE_RETENTION_MS = 60 * 60 * 1000;
const NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,63}$/;

type CachedState = { revision: number; payload: unknown; lastAccessAt: number };

interface StateEnvelope {
  formatVersion: 1;
  namespace: string;
  revision: number;
  updatedAt: number;
  payloadSha256: string;
  payload: unknown;
}

export interface StateCommitResult {
  committed: boolean;
  revision: number;
  reason?: string;
  payload?: unknown;
}

function serializePayload(payload: unknown): string | null {
  try {
    const json = JSON.stringify(payload);
    if (json === undefined || Buffer.byteLength(json, "utf8") > MAX_STATE_BYTES) {
      return null;
    }
    return json;
  } catch {
    return null;
  }
}

function payloadHash(payloadJson: string): string {
  return createHash("sha256").update(payloadJson).digest("hex");
}

export class ExtensionStateManager {
  private readonly states = new Map<string, CachedState>();
  private readonly stateDir: string;

  constructor(runtimeDir: string) {
    ensureRuntimeDirectory(runtimeDir);
    this.stateDir = join(runtimeDir, "extension-state");
    ensureRuntimeDirectory(this.stateDir);
  }

  private isValidNamespace(namespace: string): boolean {
    return NAMESPACE_PATTERN.test(namespace);
  }

  /** Prune idle entries first, then oldest entries, while retaining the active namespace. */
  private pruneStates(now = Date.now(), preserveNamespace?: string): void {
    for (const [namespace, state] of this.states) {
      if (namespace !== preserveNamespace && now - state.lastAccessAt > EXTENSION_STATE_CACHE_RETENTION_MS) {
        this.states.delete(namespace);
      }
    }
    while (this.states.size > MAX_CACHED_EXTENSION_STATES) {
      const oldest = this.states.keys().next().value;
      if (typeof oldest !== "string") break;
      if (oldest === preserveNamespace) {
        const next = this.states.keys().next();
        if (next.done) break;
        this.states.delete(next.value as string);
      } else {
        this.states.delete(oldest);
      }
    }
  }

  private statePath(namespace: string): string {
    const hash = createHash("sha256").update(namespace).digest("hex");
    return join(this.stateDir, `${hash}.json`);
  }

  private backupPath(namespace: string): string {
    return `${this.statePath(namespace)}.bak`;
  }

  private readEnvelope(filePath: string, namespace: string): StateEnvelope | null {
    try {
      const content = readRuntimeFile(filePath);
      const value: unknown = JSON.parse(content);
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;

      const envelope = value as Record<string, unknown>;
      const revision = envelope.revision;
      const updatedAt = envelope.updatedAt;
      const payloadSha256 = envelope.payloadSha256;
      if (
        envelope.formatVersion !== 1
        || envelope.namespace !== namespace
        || typeof revision !== "number"
        || !Number.isSafeInteger(revision)
        || revision < 0
        || typeof updatedAt !== "number"
        || typeof payloadSha256 !== "string"
      ) {
        return null;
      }

      const payloadJson = serializePayload(envelope.payload);
      if (payloadJson === null || payloadHash(payloadJson) !== payloadSha256) {
        return null;
      }

      return {
        formatVersion: 1,
        namespace,
        revision,
        updatedAt,
        payloadSha256,
        payload: envelope.payload,
      };
    } catch (error) {
      if (isUnsafeRuntimePath(error)) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      return null;
    }
  }

  loadState(namespace: string): { revision: number; payload: unknown } | null {
    if (!this.isValidNamespace(namespace)) return null;
    const now = Date.now();
    this.pruneStates(now);
    const cached = this.states.get(namespace);
    if (cached) {
      cached.lastAccessAt = now;
      // Map insertion order is the deterministic LRU order used by pruning.
      this.states.delete(namespace);
      this.states.set(namespace, cached);
      return { revision: cached.revision, payload: cached.payload };
    }

    const envelope = this.readEnvelope(this.statePath(namespace), namespace)
      ?? this.readEnvelope(this.backupPath(namespace), namespace);
    if (!envelope) return null;

    const state = { revision: envelope.revision, payload: envelope.payload, lastAccessAt: now };
    this.states.set(namespace, state);
    this.pruneStates(now, namespace);
    return { revision: state.revision, payload: state.payload };
  }

  commitState(namespace: string, expectedRevision: number, payload: unknown): StateCommitResult {
    if (!this.isValidNamespace(namespace)) {
      return { committed: false, revision: 0, reason: "Invalid namespace" };
    }
    const payloadJson = serializePayload(payload);
    const current = this.loadState(namespace);
    const currentRevision = current?.revision ?? 0;

    if (payloadJson === null) {
      return {
        committed: false,
        revision: currentRevision,
        reason: "Invalid extension state or payload exceeds 64 KiB limit",
      };
    }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      return { committed: false, revision: currentRevision, reason: "Invalid expected revision" };
    }
    if (expectedRevision !== currentRevision) {
      return {
        committed: false,
        revision: currentRevision,
        reason: "Revision mismatch",
        ...(current ? { payload: current.payload } : {}),
      };
    }

    const envelope: StateEnvelope = {
      formatVersion: 1,
      namespace,
      revision: currentRevision + 1,
      updatedAt: Date.now(),
      payloadSha256: payloadHash(payloadJson),
      payload,
    };
    const statePath = this.statePath(namespace);
    const backupPath = this.backupPath(namespace);
    const tempPath = `${statePath}.tmp.${process.pid}.${randomUUID()}`;

    try {
      writeRuntimeFile(tempPath, JSON.stringify(envelope), { mode: 0o600 });
      const file = openSync(tempPath, "r");
      try {
        fsyncSync(file);
      } finally {
        closeSync(file);
      }

      if (this.readEnvelope(statePath, namespace)) {
        writeRuntimeFile(backupPath, readRuntimeFile(statePath), { mode: 0o600 });
      }
      renameSync(tempPath, statePath);

      try {
        const directory = openSync(dirname(statePath), "r");
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      } catch {
        // Directory fsync is unavailable on some platforms.
      }

      const state = { revision: envelope.revision, payload, lastAccessAt: Date.now() };
      this.states.delete(namespace);
      this.states.set(namespace, state);
      this.pruneStates(state.lastAccessAt, namespace);
      return { committed: true, revision: envelope.revision };
    } catch (error) {
      if (isUnsafeRuntimePath(error)) throw error;
      return { committed: false, revision: currentRevision, reason: "Failed to persist extension state" };
    } finally {
      removeRuntimeFile(tempPath);
    }
  }

  getCurrentRevision(namespace: string): number {
    return this.isValidNamespace(namespace) ? (this.loadState(namespace)?.revision ?? 0) : 0;
  }
}
