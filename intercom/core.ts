import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomClient } from "./broker/client.ts";
import type { IntercomConfig } from "./config.ts";
import type { ReplyTracker } from "./reply-tracker.ts";
import type { CancellationState, DeliveryState, Message, MessageControl, MessageReceiptStatus, SessionInfo } from "./types.ts";
import type { InboundMessageEntry } from "./inbound.ts";

/** Shared runtime surface handed to extracted intercom subsystems.
 * Mutable session state stays owned by the composition root (index.ts);
 * modules receive this facade so ownership never becomes ambiguous. */
export interface IntercomCore {
  pi: ExtensionAPI;
  config: IntercomConfig;
  replyTracker: ReplyTracker;
  /** Dedupe cache for inbound broker messages (key: fromId\0messageId). */
  seenInboundMessages: Map<string, number>;
  readonly client: IntercomClient | null;
  readonly generation: number;
  readonly runtimeStarted: boolean;
  readonly managedStartupPending: boolean;
  readonly runtimeContext: ExtensionContext | null;
  ensureConnected(reason: "startup" | "background" | "tool" | "overlay"): Promise<IntercomClient>;
  resolveSessionTarget(activeClient: IntercomClient, nameOrId: string): Promise<string | null>;
  syncPresenceIdentity(sessionId: string): void;
  dismissIncomingAsk(messageId: string): void;
  waitForReply(
    from: string,
    replyTo: string,
    signal?: AbortSignal,
    cancelOnAbort?: () => void,
    getDeliveryState?: () => string,
  ): Promise<Message>;
  rejectReplyWaiter(error: Error): void;
  /** True while a blocking ask awaits its reply. */
  hasActiveReplyWaiter(): boolean;
  /** Resolve the active ask waiter when a broker message matches sender+replyTo. */
  tryResolveReplyWaiter(from: SessionInfo, message: Message): boolean;
  emitMessageReceipt(messageId: string, status: MessageReceiptStatus, detail?: string): void;
  getLiveContext(ctx?: ExtensionContext | null, generation?: number): ExtensionContext | null;
  handleMessageControl(control: MessageControl): void;
  handleIncomingMessage(ctx: ExtensionContext, from: SessionInfo, message: Message): void;
  sendIncomingMessage(
    entry: InboundMessageEntry,
    delivery: "trigger" | "steer",
    generation?: number,
    forceTrigger?: boolean,
  ): void;
  latestDeliveryState(messageId: string | null, fallback: string): string;
  outboundDeliveryDetails(
    messageId: string,
    sentAt: number,
    delivered: boolean,
    fallbackState: string,
    brokerDeliveryState?: DeliveryState,
    cancellationState?: CancellationState,
  ): {
    messageId: string;
    delivered: boolean;
    deliveryState: string;
    sentAt: number;
    deliveredAt?: number;
    receiptAt?: number;
    cancellationState?: CancellationState;
  };
  formatOutboundDelivery(details: ReturnType<IntercomCore["outboundDeliveryDetails"]>): string;
}
