import type { Attachment } from "./types.ts";

/** Semantic limits keep a single Intercom delivery from consuming excessive model context. */
export const INTERCOM_MAX_TEXT_BYTES = 32 * 1024;
export const INTERCOM_MAX_ATTACHMENTS = 8;
export const INTERCOM_MAX_ATTACHMENT_CONTENT_BYTES = 64 * 1024;
export const INTERCOM_MAX_ATTACHMENT_NAME_BYTES = 512;
export const INTERCOM_MAX_ATTACHMENT_LANGUAGE_BYTES = 128;

/**
 * Maximum UTF-8 bytes used when an inbound message is rendered into model
 * context. This is intentionally below the transport limits: the complete
 * payload remains in the Message and message details for the inline renderer.
 */
export const INTERCOM_MODEL_VISIBLE_CONTEXT_MAX_BYTES = 16 * 1024;
/** Maximum rows retained by list/list-cwd summaries. */
export const INTERCOM_SUMMARY_MAX_LIST_ROWS = 48;
/** Maximum rows retained by pending-ask summaries. */
export const INTERCOM_SUMMARY_MAX_PENDING_ROWS = 32;
/** Maximum physical lines in any model-visible Intercom summary. */
export const INTERCOM_SUMMARY_MAX_LINES = 64;

/** Appended to bounded model context when part of the payload is omitted. */
export const INTERCOM_MODEL_VISIBLE_TRUNCATION_MARKER =
  "\n\n[Intercom context truncated; full payload is retained in message details.]";

/** Appended to summaries when rows are omitted by line or byte limits. */
export const INTERCOM_SUMMARY_OMITTED_MARKER = (count: number): string =>
  `… ${Math.max(1, count)} more omitted; use a narrower query.`;

/**
 * Bound a line-oriented model summary without ever emitting a partial JSON
 * object. The first lines win (headings and summary rows), then one explicit
 * omission marker is appended. Limits are UTF-8 byte limits, not JS length.
 */
export function renderIntercomSummary(
  lines: readonly string[],
  options: {
    maxBytes?: number;
    maxLines?: number;
    omittedMarker?: (count: number) => string;
  } = {},
): string {
  const maxBytes = options.maxBytes ?? INTERCOM_MODEL_VISIBLE_CONTEXT_MAX_BYTES;
  const maxLines = Math.max(1, options.maxLines ?? INTERCOM_SUMMARY_MAX_LINES);
  if (maxBytes <= 0) return "";

  // Callers commonly provide sections containing deliberate newlines (for
  // example a heading followed by a session row). Flatten those sections into
  // physical lines before applying maxLines; otherwise one array item could
  // smuggle an arbitrary number of lines past the bound.
  const source = lines.flatMap((line) => String(line).replace(/\r\n?/gu, "\n").split("\n"));
  const join = (items: readonly string[]) => items.join("\n");
  if (source.length <= maxLines && Buffer.byteLength(join(source), "utf8") <= maxBytes) {
    return join(source);
  }

  const omittedMarker = options.omittedMarker ?? INTERCOM_SUMMARY_OMITTED_MARKER;
  const visible: string[] = [];
  let omitted = 0;
  for (let index = 0; index < source.length; index += 1) {
    // Reserve one physical line for the marker whenever any source line is omitted.
    if (visible.length >= maxLines - 1) {
      omitted = source.length - index;
      break;
    }
    const candidate = join([...visible, source[index]!]);
    if (Buffer.byteLength(candidate, "utf8") > maxBytes) {
      omitted = source.length - index;
      break;
    }
    visible.push(source[index]!);
  }

  // Make room for a marker even when the byte budget is hit exactly. Removing
  // complete lines preserves summary validity and keeps the first rows useful.
  // A custom marker is untrusted input too; keep it to one physical line so
  // it cannot defeat the maxLines guarantee.
  let marker = omittedMarker(omitted).replace(/[\r\n]+/gu, " ");
  while (visible.length > 0 && Buffer.byteLength(join([...visible, marker]), "utf8") > maxBytes) {
    visible.pop();
    omitted += 1;
    marker = omittedMarker(omitted).replace(/[\r\n]+/gu, " ");
  }
  if (Buffer.byteLength(marker, "utf8") > maxBytes) {
    return truncateIntercomUtf8(marker, maxBytes);
  }
  return join([...visible, marker]);
}

/** Keep structured supervisor replies useful without retaining arbitrary data. */
export function compactIntercomStructuredReply(value: unknown, maxBytes = 4 * 1024): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const responses = (value as Record<string, unknown>).responses;
  if (!Array.isArray(responses)) return undefined;
  const compacted = responses.slice(0, 32).map((response) => {
    if (!response || typeof response !== "object" || Array.isArray(response)) return undefined;
    const item = response as Record<string, unknown>;
    const id = typeof item.id === "string" ? truncateIntercomUtf8(item.id, 128) : "";
    const raw = item.value;
    let boundedValue: string | (string | undefined)[] | undefined;
    if (typeof raw === "string") {
      boundedValue = truncateIntercomUtf8(raw, 512);
    } else if (Array.isArray(raw)) {
      boundedValue = raw.slice(0, 32).map((entry) => typeof entry === "string" ? truncateIntercomUtf8(entry, 256) : undefined);
    }
    return { id, value: boundedValue };
  }).filter((entry) => entry !== undefined);
  for (let count = compacted.length; count >= 0; count -= 1) {
    const result = { responses: compacted.slice(0, count) };
    if (Buffer.byteLength(JSON.stringify(result), "utf8") <= maxBytes) return result;
  }
  return { responses: [] };
}

export interface IntercomInput {
  text: string;
  attachments?: readonly Attachment[];
}

export function validateIntercomInput(input: IntercomInput): string | null {
  const textBytes = Buffer.byteLength(input.text, "utf8");
  if (textBytes > INTERCOM_MAX_TEXT_BYTES) {
    return `message text exceeds the 32 KiB UTF-8 limit (${textBytes} bytes; max ${INTERCOM_MAX_TEXT_BYTES})`;
  }

  const attachments = input.attachments ?? [];
  if (attachments.length > INTERCOM_MAX_ATTACHMENTS) {
    return `too many attachments (${attachments.length}; max ${INTERCOM_MAX_ATTACHMENTS})`;
  }

  let attachmentContentBytes = 0;
  for (const attachment of attachments) {
    const nameBytes = Buffer.byteLength(attachment.name, "utf8");
    if (nameBytes > INTERCOM_MAX_ATTACHMENT_NAME_BYTES) {
      return `attachment name exceeds the 512-byte UTF-8 limit (${nameBytes} bytes; max ${INTERCOM_MAX_ATTACHMENT_NAME_BYTES})`;
    }
    const languageBytes = Buffer.byteLength(attachment.language ?? "", "utf8");
    if (languageBytes > INTERCOM_MAX_ATTACHMENT_LANGUAGE_BYTES) {
      return `attachment language exceeds the 128-byte UTF-8 limit (${languageBytes} bytes; max ${INTERCOM_MAX_ATTACHMENT_LANGUAGE_BYTES})`;
    }
    attachmentContentBytes += Buffer.byteLength(attachment.content, "utf8");
    if (attachmentContentBytes > INTERCOM_MAX_ATTACHMENT_CONTENT_BYTES) {
      return `attachment content exceeds the 64 KiB total UTF-8 limit (${attachmentContentBytes} bytes; max ${INTERCOM_MAX_ATTACHMENT_CONTENT_BYTES})`;
    }
  }

  return null;
}

function attachmentModelPrefix(attachment: Attachment): string {
  return attachment.language
    ? `\n\n---\nAttachment: ${attachment.name}\n~~~${attachment.language}\n`
    : `\n\n---\nAttachment: ${attachment.name}\n`;
}

function attachmentModelSuffix(attachment: Attachment): string {
  return attachment.language ? "\n~~~" : "";
}

function formatAttachmentsForModel(attachments: readonly Attachment[]): string {
  return attachments
    .map((attachment) => `${attachmentModelPrefix(attachment)}${attachment.content}${attachmentModelSuffix(attachment)}`)
    .join("");
}

/**
 * Truncate a string to a UTF-8 byte budget without splitting a Unicode code
 * point. The returned string is always at most `maxBytes` bytes long.
 */
export function truncateIntercomUtf8(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;

  let bytes = 0;
  let end = 0;
  for (const character of input) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxBytes) break;
    bytes += characterBytes;
    end += character.length;
  }
  return input.slice(0, end);
}

/**
 * Render inbound content for the model while retaining the complete payload
 * in the Message and `details` passed to the message renderer. Small messages
 * are returned byte-for-byte unchanged; oversized messages receive an
 * explicit marker and are bounded by the model-visible UTF-8 budget.
 */
export function renderIntercomModelVisibleContext(
  text: string,
  attachments: readonly Attachment[] = [],
  maxBytes = INTERCOM_MODEL_VISIBLE_CONTEXT_MAX_BYTES,
): string {
  if (maxBytes <= 0) return "";

  const rendered = `${text}${formatAttachmentsForModel(attachments)}`;
  if (Buffer.byteLength(rendered, "utf8") <= maxBytes) {
    return rendered;
  }

  const marker = INTERCOM_MODEL_VISIBLE_TRUNCATION_MARKER;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (markerBytes >= maxBytes) {
    return truncateIntercomUtf8(marker, maxBytes);
  }

  // Reserve attachment headers and language fences first. This keeps useful
  // metadata visible even when a large text body leaves no room for content.
  const metadata = attachments.map((attachment) => `${attachmentModelPrefix(attachment)}${attachmentModelSuffix(attachment)}`);
  const metadataBytes = metadata.reduce((total, value) => total + Buffer.byteLength(value, "utf8"), 0);
  const payloadBudget = maxBytes - markerBytes - metadataBytes;
  if (payloadBudget < 0) {
    return `${truncateIntercomUtf8(rendered, maxBytes - markerBytes)}${marker}`;
  }

  let remaining = payloadBudget;
  let bounded = truncateIntercomUtf8(text, remaining);
  remaining -= Buffer.byteLength(bounded, "utf8");
  for (const attachment of attachments) {
    const content = truncateIntercomUtf8(attachment.content, remaining);
    bounded += attachmentModelPrefix(attachment) + content + attachmentModelSuffix(attachment);
    remaining -= Buffer.byteLength(content, "utf8");
  }
  return `${bounded}${marker}`;
}

/**
 * Render the complete inbound message that is exposed to the model. The
 * envelope is deliberately an input to this helper: sender identity, cwd,
 * reply instructions, and delivery metadata all consume the same UTF-8
 * budget as message text and attachments. Message details are not changed,
 * so callers can still retain the complete payload for the inline renderer.
 */
export function renderIntercomModelVisibleMessage(
  envelope: string,
  text: string,
  attachments: readonly Attachment[] = [],
  maxBytes = INTERCOM_MODEL_VISIBLE_CONTEXT_MAX_BYTES,
): string {
  if (maxBytes <= 0) return "";

  const payload = `${text}${formatAttachmentsForModel(attachments)}`;
  const rendered = `${envelope}${payload}`;
  if (Buffer.byteLength(rendered, "utf8") <= maxBytes) {
    return rendered;
  }

  const marker = INTERCOM_MODEL_VISIBLE_TRUNCATION_MARKER;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (markerBytes >= maxBytes) {
    return truncateIntercomUtf8(marker, maxBytes);
  }

  const contentBudget = maxBytes - markerBytes;
  const envelopeBytes = Buffer.byteLength(envelope, "utf8");
  if (envelopeBytes >= contentBudget) {
    // Keep the beginning of the envelope (which starts with sender identity)
    // and append the marker even when untrusted/display metadata is huge.
    return `${truncateIntercomUtf8(envelope, contentBudget)}${marker}`;
  }

  // Bound the remaining payload with its structured renderer so attachment
  // names/fences stay visible when large text consumes the available budget.
  return `${envelope}${renderIntercomModelVisibleContext(text, attachments, maxBytes - envelopeBytes)}`;
}

export function validateIntercomActionInput(
  action: string,
  text: unknown,
  attachments?: readonly Attachment[],
): string | null {
  if ((action !== "send" && action !== "ask" && action !== "reply") || typeof text !== "string") {
    return null;
  }
  return validateIntercomInput({ text, attachments });
}

export function assertValidIntercomInput(input: IntercomInput): void {
  const error = validateIntercomInput(input);
  if (error) {
    throw new Error(`Invalid Intercom input: ${error}`);
  }
}
