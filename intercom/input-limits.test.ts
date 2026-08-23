import assert from "node:assert/strict";
import test from "node:test";
import {
  INTERCOM_MODEL_VISIBLE_CONTEXT_MAX_BYTES,
  INTERCOM_MODEL_VISIBLE_TRUNCATION_MARKER,
  compactIntercomStructuredReply,
  renderIntercomModelVisibleContext,
  renderIntercomModelVisibleMessage,
  renderIntercomSummary,
} from "./input-limits.ts";

test("leaves a small ASCII message unchanged", () => {
  assert.equal(renderIntercomModelVisibleContext("hello from intercom"), "hello from intercom");
});

test("renders attachment metadata and content for a small message", () => {
  const rendered = renderIntercomModelVisibleContext("See the file", [{
    type: "snippet",
    name: "résumé.ts",
    language: "typescript",
    content: "export const answer = 42;",
  }]);

  assert.match(rendered, /See the file/);
  assert.match(rendered, /Attachment: résumé\.ts/);
  assert.match(rendered, /~~~typescript/);
  assert.match(rendered, /export const answer = 42;/);
});

test("keeps attachment metadata visible when oversized text consumes the budget", () => {
  const rendered = renderIntercomModelVisibleContext(
    "x".repeat(10_000),
    [{ type: "file", name: "full-report.txt", content: "attachment body" }],
    256,
  );

  assert.match(rendered, /Attachment: full-report\.txt/);
  assert.ok(Buffer.byteLength(rendered, "utf8") <= 256);
  assert.ok(rendered.endsWith(INTERCOM_MODEL_VISIBLE_TRUNCATION_MARKER));
});

test("bounds aggregate text and attachment content", () => {
  const maxBytes = 192;
  const rendered = renderIntercomModelVisibleContext(
    "text ".repeat(100),
    Array.from({ length: 4 }, (_, index) => ({
      type: "context" as const,
      name: `attachment-${index}.txt`,
      content: "payload ".repeat(100),
    })),
    maxBytes,
  );

  assert.ok(Buffer.byteLength(rendered, "utf8") <= maxBytes);
  assert.ok(rendered.endsWith(INTERCOM_MODEL_VISIBLE_TRUNCATION_MARKER));
});

test("does not split multibyte UTF-8 characters when truncating", () => {
  const maxBytes = 256;
  const rendered = renderIntercomModelVisibleContext("😀漢字é".repeat(200), [], maxBytes);

  assert.ok(Buffer.byteLength(rendered, "utf8") <= maxBytes);
  assert.ok(rendered.endsWith(INTERCOM_MODEL_VISIBLE_TRUNCATION_MARKER));
  assert.equal(Buffer.from(rendered, "utf8").toString("utf8"), rendered);
  assert.equal(rendered.includes("�"), false);
});

test("bounds the complete model-visible message, including its envelope", () => {
  const maxBytes = 256;
  const envelope = `**From ${"é".repeat(80)}** (${"cwd/".repeat(80)})\n\nTo reply, use the intercom tool\n\n_id ${"😀".repeat(40)}_\n\n`;
  const rendered = renderIntercomModelVisibleMessage(envelope, "payload ".repeat(200), [], maxBytes);

  assert.ok(Buffer.byteLength(rendered, "utf8") <= maxBytes);
  assert.ok(rendered.endsWith(INTERCOM_MODEL_VISIBLE_TRUNCATION_MARKER));
  assert.equal(Buffer.from(rendered, "utf8").toString("utf8"), rendered);
  assert.equal(rendered.includes("�"), false);
});

test("keeps the envelope and bounds payload with one shared UTF-8 budget", () => {
  const maxBytes = 256;
  const envelope = "**From sender** (/work/project)\n\n_id message_1_\n\n";
  const rendered = renderIntercomModelVisibleMessage(envelope, "😀漢字é".repeat(200), [], maxBytes);

  assert.ok(rendered.startsWith(envelope));
  assert.ok(Buffer.byteLength(rendered, "utf8") <= maxBytes);
  assert.ok(rendered.endsWith(INTERCOM_MODEL_VISIBLE_TRUNCATION_MARKER));
});

test("keeps attachment metadata within the complete-message budget", () => {
  const maxBytes = 256;
  const envelope = "**From sender** (/work)\n\n_id message_1_\n\n";
  const rendered = renderIntercomModelVisibleMessage(
    envelope,
    "x".repeat(10_000),
    [{ type: "file", name: "full-report.txt", content: "attachment body" }],
    maxBytes,
  );

  assert.ok(rendered.startsWith(envelope));
  assert.match(rendered, /Attachment: full-report\.txt/);
  assert.ok(Buffer.byteLength(rendered, "utf8") <= maxBytes);
  assert.ok(rendered.endsWith(INTERCOM_MODEL_VISIBLE_TRUNCATION_MARKER));
});

test("uses the documented default model-visible budget", () => {
  const envelope = "**From sender** (/work)\n\n_id message_1_\n\n";
  const rendered = renderIntercomModelVisibleMessage(
    envelope,
    "x".repeat(INTERCOM_MODEL_VISIBLE_CONTEXT_MAX_BYTES + 1),
  );

  assert.ok(Buffer.byteLength(rendered, "utf8") <= INTERCOM_MODEL_VISIBLE_CONTEXT_MAX_BYTES);
  assert.ok(rendered.endsWith(INTERCOM_MODEL_VISIBLE_TRUNCATION_MARKER));
});

test("summary-first output bounds UTF-8 bytes and physical lines with an omission marker", () => {
  const rendered = renderIntercomSummary(
    ["**Sessions:**", ...Array.from({ length: 100 }, (_, index) => `- ${index}: ${"😀".repeat(100)}`)],
    { maxBytes: 512, maxLines: 6 },
  );
  assert.ok(Buffer.byteLength(rendered, "utf8") <= 512);
  assert.ok(rendered.split("\n").length <= 6);
  assert.match(rendered, /omitted/);
  assert.match(rendered, /Sessions/);
  assert.doesNotMatch(rendered, /\\n/);
});

test("counts embedded newlines toward the physical line bound", () => {
  const rendered = renderIntercomSummary(
    ["**Current session:**\n- sender", ...Array.from({ length: 20 }, (_, index) => `- ${index}: 😀`)],
    { maxBytes: 512, maxLines: 4 },
  );
  assert.ok(rendered.split("\n").length <= 4);
  assert.match(rendered, /Current session/);
  assert.match(rendered, /omitted/);
  assert.doesNotMatch(rendered, /\\n/);
});

test("structured supervisor details are allowlisted and bounded", () => {
  const compacted = compactIntercomStructuredReply({
    responses: Array.from({ length: 40 }, (_, index) => ({ id: `q-${index}`, value: "😀".repeat(2_000) })),
    secret: "must not be retained",
  });
  assert.ok(compacted && typeof compacted === "object");
  assert.equal("secret" in (compacted as Record<string, unknown>), false);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted), "utf8") <= 4 * 1024);
});
