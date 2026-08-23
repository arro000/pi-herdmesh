import type { Message, SessionInfo } from "./types.ts";
import { formatContextUsage } from "./format-context.ts";
import { truncateIntercomUtf8 } from "./input-limits.ts";

/** Return the case-insensitive session names that occur more than once. */
export function duplicateSessionNames(sessions: readonly SessionInfo[]): Set<string> {
  return new Set(
    sessions
      .map((session) => session.name?.toLowerCase())
      .filter((name): name is string => Boolean(name))
      .filter((name, index, names) => names.indexOf(name) !== index),
  );
}

/**
 * Choose the shortest useful ID prefix for each session. Prefixes are at
 * least eight characters and extend past the longest shared prefix; when an
 * ID contains a dash, stop at that segment boundary for readability.
 */
export function sessionIdPrefixes(sessions: readonly SessionInfo[]): Map<string, string> {
  const prefixes = new Map<string, string>();
  for (const session of sessions) {
    let longestSharedPrefix = 0;
    for (const other of sessions) {
      if (other.id === session.id) continue;
      let length = 0;
      while (length < session.id.length && session.id[length] === other.id[length]) {
        length += 1;
      }
      longestSharedPrefix = Math.max(longestSharedPrefix, length);
    }
    const minimumLength = Math.max(8, longestSharedPrefix + 1);
    const groupBoundary = session.id.indexOf("-", minimumLength);
    const length = groupBoundary === -1 ? minimumLength : groupBoundary;
    prefixes.set(session.id, session.id.slice(0, length));
  }
  return prefixes;
}

/** Format a human-readable session name, disambiguating duplicate names. */
export function formatSessionLabel(session: SessionInfo, duplicates: ReadonlySet<string>): string {
  if (!session.name) return session.id;
  return duplicates.has(session.name.toLowerCase())
    ? `${session.name} (${session.id.slice(0, 8)})`
    : session.name;
}

/** Render one bounded row for list/list-cwd tool summaries. */
export function formatSessionListRow(
  session: SessionInfo,
  currentCwd: string,
  isSelf: boolean,
  idPrefix: string,
): string {
  // Session metadata is supplied by another runtime. Keep rows useful while
  // preventing a malicious/buggy registration from consuming the summary.
  const bounded = (value: string, maxBytes: number) => truncateIntercomUtf8(value, maxBytes);
  const name = bounded(session.name || "Unnamed session", 128);
  const cwd = bounded(session.cwd, 256);
  const model = bounded(session.model, 128);
  const status = session.status ? bounded(session.status, 128) : undefined;
  const tags = [isSelf ? "self" : session.cwd === currentCwd ? "same cwd" : undefined, status]
    .filter((tag): tag is string => Boolean(tag));
  const suffix = tags.length ? ` [${tags.join(", ")}]` : "";
  return `• ${name} (${bounded(idPrefix, 128)}) — ${cwd} (${model}${formatContextUsage(session)})${suffix}`;
}

/** Normalize arbitrary tool input into a compact single-line preview. */
export function previewText(value: unknown, maxLength = 72): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return truncateIntercomUtf8(normalized, maxLength);
}

/** Extract the first text item from a Pi tool result for inline rendering. */
export function firstTextContent(result: { content?: Array<{ type: string; text?: string }> }): string {
  return result.content
    ?.find((item) => item.type === "text" && typeof item.text === "string")
    ?.text?.replace(/\*\*/g, "") ?? "";
}

/** Render finite message timestamps consistently in delivery metadata. */
export function formatMessageTimestamp(timestamp: number | undefined): string | undefined {
  return typeof timestamp === "number" && Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : undefined;
}

/** Project wire delivery metadata into the compact inbound message envelope. */
export function formatInboundDeliveryMetadata(message: Message): string {
  const parts = [`id ${message.id}`];
  if (typeof message.senderSequence === "number") parts.push(`seq ${message.senderSequence}`);
  if (message.supersedes) parts.push(`supersedes ${message.supersedes}`);
  if (message.retryOf) parts.push(`retry of ${message.retryOf}`);
  const sentAt = formatMessageTimestamp(message.timestamp);
  if (sentAt) parts.push(`sent ${sentAt}`);
  const brokerDeliveredAt = formatMessageTimestamp(message.brokerDeliveredAt);
  if (brokerDeliveredAt) parts.push(`broker delivered ${brokerDeliveredAt}`);
  const receiverReceivedAt = formatMessageTimestamp(message.receiverReceivedAt);
  if (receiverReceivedAt) parts.push(`receiver received ${receiverReceivedAt}`);
  const injectedAt = formatMessageTimestamp(message.injectedAt);
  if (injectedAt) parts.push(`injected ${injectedAt}`);
  return parts.join(" · ");
}
