/** UTF-8 byte-safe bounds for model-visible output. */
export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function clipUtf8(value: string, maxBytes: number, marker = "…"): string {
  if (maxBytes <= 0) return "";
  if (utf8Bytes(value) <= maxBytes) return value;
  const suffixBytes = utf8Bytes(marker);
  if (suffixBytes >= maxBytes) {
    let out = "";
    for (const char of marker) {
      if (utf8Bytes(out + char) > maxBytes) break;
      out += char;
    }
    return out;
  }
  let out = "";
  for (const char of value) {
    if (utf8Bytes(out + char) + suffixBytes > maxBytes) break;
    out += char;
  }
  return out + marker;
}

/** Serialize arbitrary tool values without leaking unbounded model-visible text. */
export function serializeModelText(value: unknown, maxBytes: number, marker = "\n...[truncated]"): string {
  let serialized: string;
  if (typeof value === "string") serialized = value;
  else {
    try { serialized = JSON.stringify(value, (_key, item) => typeof item === "bigint" ? `${item}n` : item, 2) ?? "null"; }
    catch { serialized = "[unserializable result]"; }
  }
  return clipUtf8(serialized, maxBytes, marker);
}

export function compactPeerIdentity(identity: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["id", "name", "cwd", "status"]) {
    const value = identity[key];
    if (typeof value === "string") out[key] = clipUtf8(value, key === "cwd" ? 256 : 128, "…");
  }
  for (const key of ["startedAt", "connectedAt", "pid"]) if (identity[key] !== undefined) out[key] = identity[key];
  return out;
}

/**
 * Size of the complete model-visible tool envelope. Pi receives both the
 * content array and details, so bounding either branch independently is not
 * sufficient. Keep this helper generic so every tool result can share the
 * exact same accounting (including JSON envelope punctuation).
 */
export function modelToolResultBytes(contentText: string, details: unknown): number {
  let serialized: string;
  try {
    serialized = JSON.stringify({ content: [{ type: "text", text: contentText }], details }) ?? "null";
  } catch {
    serialized = JSON.stringify({ content: [{ type: "text", text: contentText }], details: "[unserializable details]" });
  }
  return utf8Bytes(serialized);
}
