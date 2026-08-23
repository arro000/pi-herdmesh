import type { SessionInfo, Message } from "../types.ts";
import { sameCwd } from "../cwd.ts";
import { writeMessage } from "./framing.ts";
import type { AskEdge, ConnectedSession, MessageReceiptRoute } from "./broker.ts";

const DISCONNECTED_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAILBOX_MESSAGE_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_MAILBOX_MESSAGES = 256;
const MAX_DISCONNECTED_SESSIONS = 256;

export interface DisconnectedSession {
  info: SessionInfo;
  disconnectedAt: number;
}

export interface MailboxMessage {
  from: SessionInfo;
  target: SessionInfo;
  message: Message;
  queuedAt: number;
}

export interface MailboxHost {
  askEdges: Map<string, AskEdge>;
  messageReceiptRoutes: Map<string, MessageReceiptRoute>;
  pruneMessageReceiptRoutes(now: number): void;
  countSharedMailboxIdentity(info: SessionInfo): number;
}

/** Durable-identity mailbox: queues mail for offline explicitly named
 * sessions and flushes it on reconnect. Ownership requires a stable session
 * ID or an explicit name+directory match; runtime aliases never inherit mail. */
export class MailboxStore {
  private disconnectedSessions = new Map<string, DisconnectedSession>();
  private mailboxMessages: MailboxMessage[] = [];

  constructor(private readonly host: MailboxHost) {}

  rememberDisconnected(info: SessionInfo, now = Date.now()): void {
    this.disconnectedSessions.set(info.id, { info: { ...info }, disconnectedAt: now });
    this.pruneDisconnectedSessions(now);
    while (this.disconnectedSessions.size > MAX_DISCONNECTED_SESSIONS) {
      const oldest = this.disconnectedSessions.entries().next().value as [string, DisconnectedSession] | undefined;
      if (!oldest) break;
      this.disconnectedSessions.delete(oldest[0]);
    }
  }

  pruneDisconnectedSessions(now = Date.now()): void {
    for (const [sessionId, session] of this.disconnectedSessions) {
      if (now - session.disconnectedAt > DISCONNECTED_SESSION_RETENTION_MS) {
        this.disconnectedSessions.delete(sessionId);
      }
    }
  }

  pruneMessages(now = Date.now()): void {
    for (let index = this.mailboxMessages.length - 1; index >= 0; index -= 1) {
      const entry = this.mailboxMessages[index]!;
      if (now - entry.queuedAt > MAILBOX_MESSAGE_RETENTION_MS) {
        if (entry.message.expectsReply) {
          this.host.askEdges.delete(entry.message.id);
        }
        this.host.messageReceiptRoutes.delete(entry.message.id);
        this.mailboxMessages.splice(index, 1);
      }
    }
  }

  queue(from: SessionInfo, target: SessionInfo, message: Message, brokerReceivedAt: number): void {
    this.pruneMessages(brokerReceivedAt);
    while (this.mailboxMessages.length >= MAX_MAILBOX_MESSAGES) {
      const evicted = this.mailboxMessages.shift();
      if (!evicted) break;
      if (evicted.message.expectsReply) {
        this.host.askEdges.delete(evicted.message.id);
      }
      this.host.messageReceiptRoutes.delete(evicted.message.id);
    }
    this.mailboxMessages.push({
      from: { ...from },
      target: { ...target },
      message: { ...message, brokerReceivedAt },
      queuedAt: brokerReceivedAt,
    });
  }

  flush(session: ConnectedSession, now = Date.now()): void {
    this.pruneMessages(now);
    const sessionName = session.info.name?.toLowerCase();
    const uniqueMailboxIdentity = this.host.countSharedMailboxIdentity(session.info) === 1;

    for (let index = 0; index < this.mailboxMessages.length;) {
      const entry = this.mailboxMessages[index]!;
      const matchesId = entry.target.id === session.info.id;
      // A sender can legitimately share the target's explicit name and cwd,
      // or change its presence to the target's identity before reconnecting.
      // Never let that sender reclaim its own queued outbound mail: stable
      // sender ID is authoritative, while name/cwd is only fallback identity.
      const matchesSenderIdentity = Boolean(
        entry.from.id === session.info.id
        || (
          sessionName
          && entry.from.name?.toLowerCase() === sessionName
          && sameCwd(entry.from.cwd, session.info.cwd)
        ),
      );
      const matchesUniqueName = Boolean(
        uniqueMailboxIdentity
        && !matchesSenderIdentity
        && sessionName
        && entry.target.name?.toLowerCase() === sessionName
        && sameCwd(entry.target.cwd, session.info.cwd),
      );
      if (!matchesId && !matchesUniqueName) {
        index += 1;
        continue;
      }

      this.mailboxMessages.splice(index, 1);
      const edge = this.host.askEdges.get(entry.message.id);
      if (edge?.to === entry.target.id) {
        edge.to = session.info.id;
      }
      const deliveredMessage: Message = {
        ...entry.message,
        brokerDeliveredAt: Date.now(),
      };
      writeMessage(session.socket, {
        type: "message",
        from: entry.from,
        message: deliveredMessage,
      });
      this.host.messageReceiptRoutes.set(entry.message.id, {
        from: entry.from.id,
        to: session.info.id,
        createdAt: entry.message.brokerReceivedAt ?? entry.queuedAt,
      });
      this.host.pruneMessageReceiptRoutes(now);
    }
  }

  findDisconnected(nameOrId: string): DisconnectedSession[] {
    this.pruneDisconnectedSessions();
    const byId = this.disconnectedSessions.get(nameOrId);
    if (byId) {
      return [byId];
    }

    const lowerName = nameOrId.toLowerCase();
    const byName = Array.from(this.disconnectedSessions.values()).filter(session => session.info.name?.toLowerCase() === lowerName);
    if (byName.length > 0) {
      return byName;
    }

    return Array.from(this.disconnectedSessions.entries())
      .filter(([id]) => id.startsWith(nameOrId))
      .map(([, session]) => session);
  }
  forgetDisconnected(id: string): void {
    this.disconnectedSessions.delete(id);
  }
  /** Sender id of a queued mail entry, or undefined when absent. */
  peekQueued(messageId: string): MailboxMessage | undefined {
    return this.mailboxMessages.find(entry => entry.message.id === messageId);
  }

  removeQueued(messageId: string): void {
    const index = this.mailboxMessages.findIndex(entry => entry.message.id === messageId);
    if (index >= 0) this.mailboxMessages.splice(index, 1);
  }

  clear(): void {
    this.disconnectedSessions.clear();
    this.mailboxMessages.length = 0;
  }
}
