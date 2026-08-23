import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { utf8Bytes } from "./output-bounds.js";

export const DAY_MS = 86_400_000;
export const COMPLETION_LINES = 40;
export const MAX_RENDERED_PROMPT_BYTES = 64 * 1024;
export const MAX_BATCH_PROMPT_BYTES = 240 * 1024;
/** Space for parent, deadline, and correlation fields appended after startup. */
export const PREFLIGHT_PROMPT_OVERHEAD_BYTES = 1024;
export const MAX_DIAGNOSTIC_BYTES = 8 * 1024;
export const MAX_RESULT_FIELD_BYTES = 8 * 1024;
export const MAX_FORK_SERIALIZED_BYTES = 48 * 1024;
export const MAX_FORK_ESTIMATED_TOKENS = 12_000;
export const FORK_BYTES_PER_TOKEN = 3;
export const MAX_REPORT_BYTES = 64 * 1024;
export const MAX_REPORT_ITEMS = 32;
export const MAX_REPORT_ITEM_CHARS = 512;
export const MAX_REPORT_SUMMARY_CHARS = 16_000;
export const MAX_INPUT_CHARS = 32_000;
export const DEFAULT_BATCH_CONCURRENCY = 4;
export const MAX_PEER_GROUP_WORKERS = 32;
export const MAX_NOTIFICATION_BATCH_RESULTS = 32;

export const STALE_PANE_GRACE_MS = 5_000;
export const ORCHESTRATOR_TOOLS = new Set(["herd_spawn", "herd_ask", "herd_wait", "herd_result", "herd_peek", "herd_list", "herd_resume", "herd_interrupt", "herd_close", "herd_manage", "herd_diagnostics"]);
export const LAZY_HERD_TOOLS = new Set(["herd_ask", "herd_send", "herd_peek", "herd_list", "herd_resume", "herd_interrupt", "herd_close", "herd_diagnostics"]);
export const AgentId = Type.String({ minLength: 1, maxLength: 128, description: "Herdr agent name or pane id" });
export const NotifyPolicy = StringEnum(["always", "if-not-waited", "blockers-only", "never"] as const);

export const SpawnSpec = Type.Object({
  task: Type.String({ minLength: 1, maxLength: MAX_INPUT_CHARS }),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  agent: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", description: "Exact project profile name; omit to use Pi defaults (there is no implicit 'default' profile)." })),
  persistent: Type.Optional(Type.Boolean({ description: "Keep the pane/session reusable after settlement; successful turns become idle, while blocked/failed/interrupted turns remain resumable." })),
  separateTab: Type.Optional(Type.Boolean()),
  spaceName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  tabName: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: DAY_MS })),
  waitTimeoutMs: Type.Optional(Type.Number({ minimum: 100, maximum: DAY_MS })),
  context: Type.Optional(StringEnum(["fresh", "fork", "handoff"] as const)),
  handoff: Type.Optional(Type.String({ maxLength: 16_000 })),
  contextFiles: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 64 })),
  wait: Type.Optional(Type.Boolean()),
  notify: Type.Optional(NotifyPolicy),
  allowNestedHerd: Type.Optional(Type.Boolean()),
  args: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 32, description: "Additional Pi CLI arguments, e.g. tool restrictions." })),
});

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;

export function validateContextFiles(files: unknown): string[] {
  if (!Array.isArray(files)) return [];
  return files.map((file, index) => {
    if (typeof file !== "string" || file.length === 0) throw new Error(`contextFiles[${index}] must be a non-empty string`);
    if (CONTROL_CHARACTERS.test(file) || /[\r\n]/u.test(file)) throw new Error(`contextFiles[${index}] must be a single line without control characters`);
    if (utf8Bytes(file) > 512) throw new Error(`contextFiles[${index}] exceeds 512 UTF-8 bytes`);
    return file;
  });
}

export function assertPromptBudget(prompt: string, workerName: string): number {
  const bytes = utf8Bytes(prompt);
  if (bytes > MAX_RENDERED_PROMPT_BYTES) {
    throw new Error(`Rendered prompt for worker '${workerName}' exceeds ${MAX_RENDERED_PROMPT_BYTES} UTF-8 bytes (${bytes}); shorten task/profile/handoff content`);
  }
  return bytes;
}
