import { getAskTimeoutMs } from "./config.ts";
import type { Message, SessionInfo } from "./types.ts";

export interface IntercomContext {
  from: SessionInfo;
  message: Message;
  receivedAt: number;
}

/**
 * Keep reply state bounded even when a peer floods us with asks or inbound
 * messages faster than Pi can start turns. These are count limits (the message
 * payload itself is bounded at ingress); eviction is deterministic oldest-first.
 */
export const MAX_PENDING_ASKS = 128;
export const MAX_PENDING_TURN_CONTEXTS = 128;

function matchesPendingSender(context: IntercomContext, to: string): boolean {
  if (context.from.id === to || context.from.id.startsWith(to)) {
    return true;
  }

  return context.from.name?.toLowerCase() === to.toLowerCase();
}

function resolvePendingSender(pending: IntercomContext[], to: string): IntercomContext {
  const exactIdMatches = pending.filter((context) => context.from.id === to);
  if (exactIdMatches.length === 1) {
    return exactIdMatches[0]!;
  }
  if (exactIdMatches.length > 1) {
    throw new Error(`Multiple pending asks from session ID "${to}" — specify \`replyTo\``);
  }

  const lowerTo = to.toLowerCase();
  const exactNameMatches = pending.filter((context) => context.from.name?.toLowerCase() === lowerTo);
  if (exactNameMatches.length === 1) {
    return exactNameMatches[0]!;
  }
  if (exactNameMatches.length > 1) {
    throw new Error(`Multiple pending asks match sender name "${to}" — specify a full session ID or \`replyTo\``);
  }

  const idPrefixMatches = pending.filter((context) => context.from.id.startsWith(to));
  if (idPrefixMatches.length === 1) {
    return idPrefixMatches[0]!;
  }
  if (idPrefixMatches.length > 1) {
    throw new Error(`Multiple pending asks match ID prefix "${to}" — use a longer session ID prefix or specify \`replyTo\``);
  }

  throw new Error(`No pending ask from "${to}"`);
}

export class ReplyTracker {
  private readonly pendingAsks = new Map<string, IntercomContext>();
  private readonly pendingTurnContexts: IntercomContext[] = [];
  private currentTurnContext: IntercomContext | null = null;

  constructor(private readonly askTimeoutMs = getAskTimeoutMs()) {}

  recordIncomingMessage(from: SessionInfo, message: Message, receivedAt = Date.now()): IntercomContext {
    const context = { from, message, receivedAt };
    // Use the supplied receive timestamp as the pruning clock. Besides making
    // tests deterministic, this ensures stale asks are removed before a new
    // one can consume a slot.
    this.pruneExpired(receivedAt);
    if (message.expectsReply) {
      // Message IDs are the only reply correlation key carried by the wire
      // protocol. Keep the first context for a duplicate ID: replacing it
      // would let a later sender (or altered duplicate) redirect an explicit
      // reply. The broker/session layer normally suppresses duplicates, but
      // this guard also makes tracker behavior deterministic for cross-sender
      // collisions and direct callers.
      if (!this.contextForMessageId(message.id)) {
        this.pendingAsks.set(message.id, context);
        this.trimPendingAsks();
      }
    }
    return context;
  }

  queueTurnContext(context: IntercomContext): void {
    this.pruneExpired(context.receivedAt);
    // The original ask is recorded in pendingAsks before it is queued, so a
    // matching sender is allowed through once. Any already queued/current
    // context, or a pending context from another sender, makes this ID a
    // duplicate and is ignored (first ID wins).
    const existing = this.contextForMessageId(context.message.id);
    if (this.pendingTurnContexts.some((item) => item.message.id === context.message.id)
      || this.currentTurnContext?.message.id === context.message.id
      || (existing && !this.sameSender(existing, context))) {
      return;
    }
    while (this.pendingTurnContexts.length >= MAX_PENDING_TURN_CONTEXTS) {
      this.pendingTurnContexts.shift();
    }
    // If a duplicate caller queues a replacement object before the original
    // ask is queued, retain the first message payload rather than allowing an
    // altered duplicate to become the active turn context.
    this.pendingTurnContexts.push(existing?.message.expectsReply === true ? existing : context);
  }

  beginTurn(now = Date.now()): void {
    this.pruneExpired(now);
    this.currentTurnContext = this.pendingTurnContexts.shift() ?? null;
  }

  endTurn(): void {
    this.currentTurnContext = null;
  }

  reset(): void {
    this.pendingAsks.clear();
    this.pendingTurnContexts.length = 0;
    this.currentTurnContext = null;
  }

  resolveReplyTarget(options: { to?: string; replyTo?: string }, now = Date.now()): IntercomContext {
    this.pruneExpired(now);

    if (options.replyTo) {
      // A turn already in progress remains replyable even if pruning removed
      // its ask from the pending map due to timeout or overflow. A normal
      // inbound send is not an ask and must never become a reply target.
      const target = this.pendingAsks.get(options.replyTo)
        ?? (this.currentTurnContext?.message.expectsReply === true
          && this.currentTurnContext.message.id === options.replyTo
          ? this.currentTurnContext
          : undefined);
      if (!target) {
        throw new Error(`No pending ask with message ID "${options.replyTo}"`);
      }
      if (options.to && !matchesPendingSender(target, options.to)) {
        throw new Error(`Pending ask "${options.replyTo}" is not from "${options.to}"`);
      }
      return target;
    }

    const pending = Array.from(this.pendingAsks.values());
    if (options.to) {
      // Include the active context when its ask was pruned. De-duplicate by
      // message ID so a still-pending current ask does not become ambiguous
      // with itself.
      const candidates = this.currentTurnContext?.message.expectsReply === true
        ? [this.currentTurnContext, ...pending.filter((item) => item.message.id !== this.currentTurnContext?.message.id)]
        : pending;
      return resolvePendingSender(candidates, options.to);
    }

    if (this.currentTurnContext?.message.expectsReply === true) {
      return this.currentTurnContext;
    }

    if (pending.length === 1) {
      return pending[0]!;
    }
    if (pending.length === 0) {
      throw new Error("No active intercom context to reply to");
    }

    throw new Error("Multiple pending asks — specify `to`");
  }

  findUniquePendingAskFrom(to: string, now = Date.now()): IntercomContext | null {
    this.pruneExpired(now);
    const candidates = Array.from(this.pendingAsks.values()).filter((context) =>
      context.from.id === to || context.from.name?.toLowerCase() === to.toLowerCase(),
    );
    return candidates.length === 1 ? candidates[0]! : null;
  }

  markReplied(replyTo: string): void {
    this.dismissPendingAsk(replyTo);
  }

  /**
   * Remove only an ask context. Message controls are broker-authorized, but a
   * stale/unknown control must not accidentally retract a normal turn context
   * that happens to reuse its message ID. Return whether an ask was tracked so
   * callers can avoid reporting a retract for an unknown message.
   */
  dismissPendingAsk(replyTo: string): boolean {
    const hasPendingAsk = this.pendingAsks.get(replyTo)?.message.expectsReply === true;
    const hasQueuedAsk = this.pendingTurnContexts.some((item) =>
      item.message.id === replyTo && item.message.expectsReply === true,
    );
    const hasCurrentAsk = this.currentTurnContext?.message.id === replyTo
      && this.currentTurnContext.message.expectsReply === true;
    if (!hasPendingAsk && !hasQueuedAsk && !hasCurrentAsk) {
      return false;
    }

    this.pendingAsks.delete(replyTo);
    for (let index = this.pendingTurnContexts.length - 1; index >= 0; index -= 1) {
      if (this.pendingTurnContexts[index]?.message.id === replyTo
        && this.pendingTurnContexts[index]?.message.expectsReply === true) {
        this.pendingTurnContexts.splice(index, 1);
      }
    }
    if (hasCurrentAsk) {
      this.currentTurnContext = null;
    }
    return true;
  }

  listPending(now = Date.now()): IntercomContext[] {
    this.pruneExpired(now);
    return Array.from(this.pendingAsks.values()).sort((a, b) => a.receivedAt - b.receivedAt);
  }

  /** Return the first retained context for an ID across all reply state. */
  private contextForMessageId(messageId: string): IntercomContext | undefined {
    const pending = this.pendingAsks.get(messageId);
    if (pending) return pending;
    const current = this.currentTurnContext?.message.id === messageId ? this.currentTurnContext : undefined;
    if (current) return current;
    return this.pendingTurnContexts.find((item) => item.message.id === messageId);
  }

  private sameSender(left: IntercomContext, right: IntercomContext): boolean {
    return left.from.id === right.from.id;
  }

  private trimPendingAsks(): void {
    if (this.pendingAsks.size <= MAX_PENDING_ASKS) {
      return;
    }

    // The active turn is the one context that must remain replyable even if
    // its ask is old. It is retained outside pendingAsks as a deliberate
    // exception to timeout/overflow cleanup until turn_end.
    const currentId = this.currentTurnContext?.message.id;
    for (const [messageId] of this.pendingAsks) {
      if (this.pendingAsks.size <= MAX_PENDING_ASKS) {
        break;
      }
      if (messageId === currentId) {
        continue;
      }
      this.pendingAsks.delete(messageId);
    }
  }

  private removeQueuedTurnContext(messageId: string): void {
    for (let index = this.pendingTurnContexts.length - 1; index >= 0; index -= 1) {
      if (this.pendingTurnContexts[index]?.message.id === messageId) {
        this.pendingTurnContexts.splice(index, 1);
      }
    }
  }

  private pruneExpired(now: number): void {
    for (const [messageId, context] of this.pendingAsks) {
      if (now - context.receivedAt > this.askTimeoutMs) {
        // Do not call dismissPendingAsk here: an active turn may still need
        // its current context to answer, even after the ask timeout elapsed.
        this.pendingAsks.delete(messageId);
        this.removeQueuedTurnContext(messageId);
      }
    }

    // Turn contexts without expectsReply are not represented in pendingAsks,
    // so prune them independently to keep the queue bounded over long runs.
    for (let index = this.pendingTurnContexts.length - 1; index >= 0; index -= 1) {
      const context = this.pendingTurnContexts[index];
      if (context && now - context.receivedAt > this.askTimeoutMs) {
        this.pendingTurnContexts.splice(index, 1);
      }
    }
  }
}
