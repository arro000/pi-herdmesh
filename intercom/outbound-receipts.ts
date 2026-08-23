import type { MessageReceiptStatus } from "./types.ts";

export const MAX_OUTBOUND_RECEIPTS = 1024;
export const OUTBOUND_RECEIPT_RETENTION_MS = 60 * 60 * 1000;
export type OutboundReceipt = { status: MessageReceiptStatus; timestamp: number; detail?: string };

const PENDING_RECEIPT_STATUSES = new Set<MessageReceiptStatus>([
  "queued",
  "receiver_received",
  "injected",
  "cancellation_requested",
]);

/** Prune diagnostics deterministically while retaining the active waiter. */
export function pruneOutboundReceipts(
  receipts: Map<string, OutboundReceipt>,
  now = Date.now(),
  currentMessageId?: string,
): void {
  for (const [messageId, receipt] of receipts) {
    const protectedReceipt = messageId === currentMessageId || PENDING_RECEIPT_STATUSES.has(receipt.status);
    if (!protectedReceipt && now - receipt.timestamp > OUTBOUND_RECEIPT_RETENTION_MS) receipts.delete(messageId);
  }
  while (receipts.size > MAX_OUTBOUND_RECEIPTS) {
    let candidate: string | undefined;
    for (const [id, receipt] of receipts) {
      if (id !== currentMessageId && !PENDING_RECEIPT_STATUSES.has(receipt.status)) {
        candidate = id;
        break;
      }
    }
    if (!candidate) {
      for (const id of receipts.keys()) {
        if (id !== currentMessageId) {
          candidate = id;
          break;
        }
      }
    }
    if (!candidate) break;
    receipts.delete(candidate);
  }
}
