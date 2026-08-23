import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomCore } from "./core.ts";
import type { Message, MessageControl, MessageReceiptStatus, SessionInfo } from "./types.ts";
import { formatAttachments } from "./supervisor-interview.ts";
import { formatInboundDeliveryMetadata } from "./presentation.ts";
import { renderIntercomModelVisibleMessage } from "./input-limits.ts";

const INBOUND_MESSAGE_DEDUPE_MAX = 1000;
const INBOUND_MESSAGE_DEDUPE_RETENTION_MS = 60 * 60 * 1000;

export interface InboundMessageEntry {
  from: SessionInfo;
  message: Message;
  replyCommand?: string;
  bodyText: string;
}

  function hasSeenInboundMessage(core: IntercomCore, from: SessionInfo, message: Message, now = Date.now()): boolean {
    for (const [key, seenAt] of core.seenInboundMessages) {
      if (now - seenAt > INBOUND_MESSAGE_DEDUPE_RETENTION_MS) {
        core.seenInboundMessages.delete(key);
      }
    }
    const key = `${from.id}\0${message.id}`;
    if (core.seenInboundMessages.has(key)) {
      return true;
    }
    core.seenInboundMessages.set(key, now);
    while (core.seenInboundMessages.size > INBOUND_MESSAGE_DEDUPE_MAX) {
      const oldestKey = core.seenInboundMessages.keys().next().value;
      if (typeof oldestKey !== "string") break;
      core.seenInboundMessages.delete(oldestKey);
    }
    return false;
  }

  export function handleMessageControl(core: IntercomCore, control: MessageControl): void {
    // BrokerMessage validation normally guarantees this shape and the broker
    // is the authority for who may control a message. Keep this defensive
    // check narrow: malformed controls must not retract local state. A valid
    // broker control still gets its receipt even when this runtime has already
    // evicted the message's local reply tracking.
    if (!control.messageId || (control.action !== "cancel" && control.action !== "supersede")) {
      return;
    }
    // This only dismisses an ask context; ordinary turn contexts and unknown
    // IDs are intentionally left untouched by ReplyTracker.
    core.replyTracker.dismissPendingAsk(control.messageId);
    if (control.action === "cancel") {
      core.emitMessageReceipt(control.messageId, "cancellation_requested", "message may already be injected or processed");
      return;
    }
    core.emitMessageReceipt(control.messageId, "superseded", control.supersededBy ? `superseded by ${control.supersededBy}` : undefined);
  }

  function shouldTriggerInboundMessage(core: IntercomCore, entry: InboundMessageEntry, forceTrigger = false): boolean {
    if (forceTrigger) {
      return true;
    }
    if (core.config.inboundTrigger === "always") {
      return true;
    }
    if (core.config.inboundTrigger === "replies") {
      return Boolean(entry.message.replyTo);
    }
    return false;
  }
  export function sendIncomingMessage(core: IntercomCore, entry: InboundMessageEntry, delivery: "trigger" | "steer", generation = core.generation, forceTrigger = false): void {
    if (core.runtimeStarted && !core.getLiveContext(core.runtimeContext, generation)) {
      return;
    }
    const injectedMessage = { ...entry.message, injectedAt: Date.now() };
    core.emitMessageReceipt(injectedMessage.id, "injected");
    const replyCommand = delivery === "steer" && entry.replyCommand && entry.message.expectsReply
      ? `intercom({ action: "reply", replyTo: ${JSON.stringify(entry.message.id)}, message: "..." })`
      : entry.replyCommand;
    const deliveredEntry = { ...entry, message: injectedMessage, replyCommand };
    core.replyTracker.queueTurnContext({ from: entry.from, message: injectedMessage, receivedAt: Date.now() });
    const senderDisplay = entry.from.name || entry.from.id.slice(0, 8);
    const replyInstruction = replyCommand ? `\n\nTo reply, use the intercom tool: ${replyCommand}` : "";
    const deliveryMetadata = formatInboundDeliveryMetadata(injectedMessage);
    const envelope = `**From ${senderDisplay}** (${entry.from.cwd})${replyInstruction}\n\n_${deliveryMetadata}_\n\n`;
    core.pi.sendMessage(
      {
        customType: "intercom_message",
        content: renderIntercomModelVisibleMessage(
          envelope,
          entry.message.content.text,
          entry.message.content.attachments,
        ),
        display: true,
        details: deliveredEntry,
      },
      delivery === "trigger" && !core.managedStartupPending && shouldTriggerInboundMessage(core, entry, forceTrigger)
        ? { triggerTurn: true }
        : { deliverAs: "steer" }
    );
  }
  export function handleIncomingMessage(core: IntercomCore, ctx: ExtensionContext, from: SessionInfo, message: Message): void {
    const messageGeneration = core.generation;
    const liveContext = core.getLiveContext(ctx, messageGeneration);
    if (!liveContext) {
      return;
    }
    const receiverReceivedAt = Date.now();
    if (hasSeenInboundMessage(core, from, message, receiverReceivedAt)) {
      core.emitMessageReceipt(message.id, "acknowledged", "duplicate message id suppressed");
      return;
    }
    const receivedMessage = { ...message, receiverReceivedAt };
    core.emitMessageReceipt(receivedMessage.id, "receiver_received");
    if (core.tryResolveReplyWaiter(from, receivedMessage)) {
      return;
    }
    const attachmentText = receivedMessage.content.attachments?.length
      ? formatAttachments(receivedMessage.content.attachments)
      : "";
    const bodyText = `${receivedMessage.content.text}${attachmentText}`;
    // Always carry the inbound ask's ID in the model-visible hint. A sender can
    // have several asks pending concurrently; relying on the active/unique
    // context would make an otherwise valid reply target nondeterministic.
    const replyCommand = core.config.replyHint && receivedMessage.expectsReply
      ? `intercom({ action: "reply", replyTo: ${JSON.stringify(receivedMessage.id)}, message: "..." })`
      : undefined;
    core.replyTracker.recordIncomingMessage(from, receivedMessage, receiverReceivedAt);
    core.emitMessageReceipt(receivedMessage.id, "acknowledged", "accepted by receiver");
    const entry = { from, message: receivedMessage, replyCommand, bodyText };
    void (async () => {
      const activeContext = core.getLiveContext(liveContext, messageGeneration);
      if (!activeContext) {
        return;
      }
      if (!activeContext.isIdle()) {
        if (!activeContext.hasUI) {
          const activeClient = core.client;
          if (!message.replyTo && activeClient?.isConnected()) {
            try {
              const result = await activeClient.send(from.id, {
                text: "This agent is running in non-interactive mode and cannot respond to intercom messages while it is working. It will continue its current task and exit when done.",
                replyTo: message.id,
              });
              if (result.delivered && core.getLiveContext(liveContext, messageGeneration)) {
                core.dismissIncomingAsk(message.id);
              }
            } catch {
              // Best-effort reply; keep the busy non-interactive session running either way.
            }
          }
          return;
        }
        sendIncomingMessage(core, entry, "steer");
        return;
      }
      if (core.getLiveContext(liveContext, messageGeneration)) {
        sendIncomingMessage(core, entry, "trigger", messageGeneration);
      }
    })();
  }
