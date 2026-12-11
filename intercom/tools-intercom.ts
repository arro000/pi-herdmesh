import { randomUUID } from "crypto";
import { resolve as resolvePath } from "node:path";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import type { IntercomClient } from "./broker/client.ts";
import { sameCwd } from "./cwd.ts";
import type { Message } from "./types.ts";
import type { IntercomConfig } from "./config.ts";
import type { ReplyTracker } from "./reply-tracker.ts";
import type { IntercomCore } from "./core.ts";
import { closeProjectPane, openProjectPane, resolveTargetInCwd, waitForProjectSession, type ProjectPaneLaunch } from "./project-agent.ts";
import {
  INTERCOM_MAX_ATTACHMENTS,
  INTERCOM_MAX_ATTACHMENT_LANGUAGE_BYTES,
  INTERCOM_MAX_ATTACHMENT_NAME_BYTES,
  INTERCOM_MAX_TEXT_BYTES,
  INTERCOM_MODEL_VISIBLE_CONTEXT_MAX_BYTES,
  INTERCOM_SUMMARY_MAX_LINES,
  INTERCOM_SUMMARY_MAX_LIST_ROWS,
  INTERCOM_SUMMARY_MAX_PENDING_ROWS,
  compactIntercomStructuredReply,
  renderIntercomModelVisibleMessage,
  renderIntercomSummary,
  truncateIntercomUtf8,
  validateIntercomActionInput,
} from "./input-limits.ts";
import {
  firstTextContent,
  formatSessionListRow,
  previewText,
  sessionIdPrefixes,
} from "./presentation.ts";
import {
  formatAttachments, formatChildOrchestratorMessage, formatSupervisorInterviewRequest,
  getErrorMessage, parseStructuredSupervisorReply, readChildOrchestratorMetadata, toError,
  validateSupervisorInterviewRequest,
  SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV,
  type ChildOrchestratorMetadata, type SupervisorInterviewRequest,
} from "./supervisor-interview.ts";

type ContactSupervisorReason = "need_decision" | "progress_update" | "interview_request";

export interface DeliveryTarget {
  id: string;
  label: string;
  projectPane?: ProjectPaneLaunch;
}

export async function resolveSessionTarget(activeClient: IntercomClient, nameOrId: string): Promise<string | null> {
  const sessions = await activeClient.listSessions();
  const byId = sessions.find(s => s.id === nameOrId);
  if (byId) {
    return byId.id;
  }
  const lowerName = nameOrId.toLowerCase();
  const byName = sessions.filter(s => s.name?.toLowerCase() === lowerName);
  if (byName.length > 1) {
    const prefixes = sessionIdPrefixes(sessions);
    const ids = byName.map((session) => prefixes.get(session.id)!).join(", ");
    throw new Error(`Multiple sessions named "${nameOrId}" are connected. Address one by the id shown in parentheses by "list" (${ids}).`);
  }
  if (byName.length === 1) {
    return byName[0]!.id;
  }

  const byIdPrefix = sessions.filter(s => s.id.startsWith(nameOrId));
  if (byIdPrefix.length === 1) {
    return byIdPrefix[0]!.id;
  }
  if (byIdPrefix.length > 1) {
    throw new Error(`Multiple sessions match ID prefix "${nameOrId}". Use a longer session ID prefix.`);
  }
  return null;
}
async function resolveSupervisorTarget(activeClient: IntercomClient, metadata: ChildOrchestratorMetadata): Promise<string | null> {
  if (metadata.orchestratorSessionId) {
    const bySessionId = await resolveSessionTarget(activeClient, metadata.orchestratorSessionId);
    if (bySessionId) {
      return bySessionId;
    }
  }
  return resolveSessionTarget(activeClient, metadata.orchestratorTarget);
}
async function resolveCwdDeliveryTarget(activeClient: IntercomClient, options: {
  to?: string;
  cwd: string;
  openProjectPaneIfMissing?: boolean;
  focus?: boolean;
  signal?: AbortSignal;
}): Promise<DeliveryTarget> {
  const sessions = await activeClient.listSessions();
  const currentSessionId = activeClient.sessionId;
  if (!currentSessionId) {
    throw new Error("Current session is not registered with intercom.");
  }
  const currentSession = sessions.find((session) => session.id === currentSessionId);
  if (!currentSession) {
    throw new Error("Current session is missing from intercom session list.");
  }

  const targetCwd = options.cwd && options.cwd !== "."
    ? resolvePath(currentSession.cwd, options.cwd)
    : currentSession.cwd;
  const existing = resolveTargetInCwd({
    sessions,
    currentSessionId,
    targetCwd,
    ...(options.to ? { to: options.to } : {}),
  });
  if (existing.kind === "found" && existing.session) {
    return { id: existing.session.id, label: options.to || existing.session.name || existing.session.id };
  }
  if (!options.openProjectPaneIfMissing) {
    throw new Error(`${existing.reason ?? `No intercom session is connected in ${targetCwd}.`} Pass openProjectPaneIfMissing: true to open a Herdr project pane and start Pi there.`);
  }

  const beforeSessionIds = new Set(sessions.map((session) => session.id));
  const projectPane = await openProjectPane({ cwd: targetCwd, focus: options.focus, signal: options.signal });
  try {
    const session = await waitForProjectSession(activeClient, {
      projectRoot: projectPane.projectRoot,
      currentSessionId,
      beforeSessionIds,
      ...(options.to ? { to: options.to } : {}),
      signal: options.signal,
    });
    return { id: session.id, label: session.name || session.id, projectPane };
  } catch (error) {
    // Readiness failure/abort must not strand a visible Herdr pane. Cleanup
    // is idempotent and intentionally best-effort so the original timeout
    // or cancellation remains the surfaced error.
    await closeProjectPane(projectPane).catch(() => undefined);
    throw error;
  }
}

export function registerIntercomTools(pi: ExtensionAPI, core: IntercomCore): void {
  const childOrchestratorMetadata = readChildOrchestratorMetadata();
  const nativeSupervisorChannelAvailable = Boolean(process.env[SUBAGENT_SUPERVISOR_CHANNEL_DIR_ENV]?.trim());
  if (childOrchestratorMetadata && !nativeSupervisorChannelAvailable) {
    pi.registerTool(defineTool({
      name: "contact_supervisor",
      label: "Contact Supervisor",
      description: "Subagent-only tool for contacting the supervisor agent that delegated this task. Use need_decision when blocked, uncertain, needing approval, or facing a product/API/scope decision before continuing; this waits for the supervisor's reply. Use interview_request when multiple structured questions need supervisor answers; this also waits for a reply. Use progress_update only for meaningful progress or unexpected discoveries that change the plan; this does not wait for a reply. Do not use for routine completion handoffs.",
      promptSnippet: "Subagent-only: contact the supervisor for decisions, structured interviews, or meaningful plan-changing updates. Do not use for routine completion handoffs.",
      promptGuidelines: [
        "Use contact_supervisor with reason='need_decision' when a subagent is blocked, uncertain, needs approval, or faces a product/API/scope decision before continuing.",
        "Use contact_supervisor with reason='interview_request' when the child needs multiple structured answers from the supervisor in one blocking exchange.",
        "Use contact_supervisor with reason='progress_update' only for meaningful progress or unexpected discoveries that change the plan.",
        "Do not use contact_supervisor for routine completion handoffs; return the final subagent result normally.",
      ],
      parameters: Type.Object({
        reason: Type.Enum(["need_decision", "progress_update", "interview_request"] as const, { type: "string",
          description: "Contact reason: 'need_decision' waits for a reply; 'interview_request' sends structured questions and waits for a reply; 'progress_update' sends a non-blocking update",
        }),
        message: Type.Optional(Type.String({
          description: "Decision request, optional interview note, or meaningful progress update for the supervisor",
        })),
        interview: Type.Optional(Type.Object({
          title: Type.Optional(Type.String()),
          description: Type.Optional(Type.String()),
          questions: Type.Array(Type.Object({
            id: Type.String(),
            type: Type.Enum(["single", "multi", "text", "image", "info"] as const, { type: "string",
              description: "Question type: single, multi, text, image, or info",
            }),
            question: Type.String(),
            options: Type.Optional(Type.Array(Type.Any())),
            context: Type.Optional(Type.String()),
          })),
        }, { description: "Structured interview request for reason='interview_request'" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const reason = params.reason as ContactSupervisorReason;
        if (reason !== "need_decision" && reason !== "progress_update" && reason !== "interview_request") {
          return {
            content: [{ type: "text", text: "Invalid reason. Use 'need_decision', 'interview_request', or 'progress_update'." }],
            details: { error: true },
          };
        }
        if ((reason === "need_decision" || reason === "progress_update") && typeof params.message !== "string") {
          return {
            content: [{ type: "text", text: `Missing 'message' parameter for reason '${reason}'.` }],
            details: { error: true },
          };
        }
        const interviewValidation = reason === "interview_request"
          ? validateSupervisorInterviewRequest(params.interview)
          : undefined;
        if (interviewValidation?.ok === false) {
          return {
            content: [{ type: "text", text: `Invalid interview request: ${interviewValidation.error}` }],
            details: { error: true },
          };
        }
        const supervisorInterview = interviewValidation?.ok === true ? interviewValidation.interview : undefined;

        let connectedClient: IntercomClient;
        try {
          connectedClient = await core.ensureConnected("tool");
        } catch (error) {
          return {
            content: [{ type: "text", text: `Intercom not connected: ${getErrorMessage(error)}` }],
            details: { error: true },
          };
        }

        core.syncPresenceIdentity(ctx.sessionManager.getSessionId());

        if (signal?.aborted) {
          return {
            content: [{ type: "text", text: "Cancelled" }],
            details: { error: true },
          };
        }

        const metadata = childOrchestratorMetadata;
        let resolvedSupervisor: string | null;
        try {
          resolvedSupervisor = await resolveSupervisorTarget(connectedClient, metadata);
        } catch (error) {
          return {
            content: [{ type: "text", text: `Failed to resolve supervisor target: ${getErrorMessage(error)}` }],
            details: { error: true },
          };
        }
        if (!resolvedSupervisor && reason !== "progress_update") {
          return {
            content: [{ type: "text", text: `Supervisor "${metadata.orchestratorTarget}" is not currently connected. Blocking requests are not queued; use a progress update or retry after the supervisor reconnects.` }],
            details: { error: true },
          };
        }
        const sendTo = resolvedSupervisor ?? metadata.orchestratorTarget;
        if (signal?.aborted) {
          return {
            content: [{ type: "text", text: "Cancelled" }],
            details: { error: true },
          };
        }
        if (sendTo === connectedClient.sessionId) {
          return {
            content: [{ type: "text", text: "Cannot message the current session" }],
            details: { error: true },
          };
        }

        if (reason === "progress_update") {
          const message = params.message as string;
          try {
            const result = await connectedClient.send(sendTo, {
              text: formatChildOrchestratorMessage("update", metadata, message),
            });
            if (!result.delivered) {
              const errorText = result.reason ?? "Session may not exist or has disconnected.";
              return {
                content: [{ type: "text", text: `Message to "${metadata.orchestratorTarget}" was not delivered: ${errorText}` }],
                details: { messageId: result.id, delivered: false, reason: result.reason },
              };
            }
            core.pi.appendEntry("intercom_sent", {
              to: metadata.orchestratorTarget,
              message: { text: message, reason },
              messageId: result.id,
              timestamp: Date.now(),
              subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
            });
            return {
              content: [{ type: "text", text: `Progress update sent to supervisor ${metadata.orchestratorTarget}` }],
              details: { messageId: result.id, delivered: true },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to send progress update: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        if (core.hasActiveReplyWaiter()) {
          return {
            content: [{ type: "text", text: "Already waiting for a reply" }],
            details: { error: true },
          };
        }

        let replyPromise: Promise<Message> | null = null;
        let deliveryState = "created";
        let questionId: string | null = null;
        try {
          questionId = randomUUID();
          replyPromise = core.waitForReply(sendTo, questionId, signal, () => connectedClient.cancelAsk(questionId!), () => core.latestDeliveryState(questionId, deliveryState));
          replyPromise.catch(() => undefined);
          if (signal?.aborted) {
            core.rejectReplyWaiter(new Error("Cancelled"));
            try {
              await replyPromise;
            } catch {
              // The waiter was intentionally rejected above; the tool result reports cancellation.
            }
            return {
              content: [{ type: "text", text: "Cancelled" }],
              details: { error: true },
            };
          }
          const requestText = reason === "interview_request"
            ? formatChildOrchestratorMessage("interview", metadata, formatSupervisorInterviewRequest(supervisorInterview!, typeof params.message === "string" ? params.message : undefined))
            : formatChildOrchestratorMessage("ask", metadata, params.message as string);
          const sendResult = await connectedClient.send(sendTo, {
            messageId: questionId,
            text: requestText,
            expectsReply: true,
          });
          deliveryState = sendResult.delivered ? "socket_delivered" : "delivery_failed";
          if (!sendResult.delivered) {
            const errorText = sendResult.reason ?? "Session may not exist or has disconnected.";
            core.rejectReplyWaiter(new Error(`Message to "${metadata.orchestratorTarget}" was not delivered: ${errorText}`));
            if (replyPromise) {
              try {
                await replyPromise;
              } catch {
                // The waiter was already rejected above. Keep the delivery failure as the only error here.
              }
            }
            return {
              content: [{ type: "text", text: `Message to "${metadata.orchestratorTarget}" was not delivered: ${errorText}` }],
              details: { error: true },
            };
          }
          core.pi.appendEntry("intercom_sent", {
            to: metadata.orchestratorTarget,
            message: {
              text: reason === "interview_request" ? requestText : params.message,
              reason,
              ...(reason === "interview_request" ? { interview: supervisorInterview } : {}),
            },
            messageId: sendResult.id,
            timestamp: Date.now(),
            subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
          });
          const replyMessage = await replyPromise;
          const replyText = replyMessage.content.text;
          const structuredReply = reason === "interview_request" ? parseStructuredSupervisorReply(replyText, supervisorInterview!) : undefined;
          core.pi.appendEntry("intercom_received", {
            from: metadata.orchestratorTarget,
            message: { text: replyText, attachments: replyMessage.content.attachments },
            messageId: replyMessage.id,
            timestamp: replyMessage.timestamp,
            subagent: { runId: metadata.runId, agent: metadata.agent, index: metadata.index },
          });
          const boundedReply = renderIntercomModelVisibleMessage(
            "**Reply from supervisor:**\n\n",
            replyText,
            replyMessage.content.attachments,
          );
          return {
            content: [{ type: "text", text: boundedReply }],
            details: structuredReply
              ? structuredReply.value !== undefined
                ? { structuredReply: compactIntercomStructuredReply(structuredReply.value) }
                : { structuredReplyParseError: truncateIntercomUtf8(structuredReply.error ?? "Unable to parse structured reply", 1024) }
              : {},
          };
        } catch (error) {
          core.rejectReplyWaiter(toError(error));
          if (replyPromise) {
            try {
              await replyPromise;
            } catch {
              // The waiter is cleanup-only on this path. The real failure is the one from the outer catch.
            }
          }
          return {
            content: [{ type: "text", text: `Failed: ${getErrorMessage(error)}` }],
            details: { error: true, ...(questionId ? { messageId: questionId, deliveryState: core.latestDeliveryState(questionId, deliveryState) } : {}) },
          };
        }
      },
      renderCall(args, theme) {
        const reason = typeof args.reason === "string" ? args.reason : "contact";
        const messagePreview = previewText(args.message, 96);
        const interview = args.interview && typeof args.interview === "object" ? args.interview as { title?: unknown } : undefined;
        let text = theme.fg("toolTitle", theme.bold("contact_supervisor "));
        text += theme.fg(reason === "need_decision" ? "warning" : reason === "progress_update" ? "muted" : "accent", reason);
        if (typeof interview?.title === "string" && interview.title.trim()) {
          text += " " + theme.fg("accent", interview.title.trim());
        }
        if (messagePreview) {
          text += "\n  " + theme.fg("dim", messagePreview);
        }
        return new Text(text, 0, 0);
      },
      renderResult(result, { isPartial }, theme, context) {
        if (isPartial) {
          return new Text(theme.fg("warning", "Waiting for supervisor..."), 0, 0);
        }
        const details = result.details as { delivered?: boolean; error?: boolean; messageId?: string; reason?: string; structuredReplyParseError?: string } | undefined;
        const textContent = firstTextContent(result);
        const failed = Boolean(context.isError || details?.error === true || details?.delivered === false);
        const parseWarning = typeof details?.structuredReplyParseError === "string";
        let text = failed
          ? theme.fg("error", "✗ ")
          : parseWarning
            ? theme.fg("warning", "⚠ ")
            : theme.fg("success", "✓ ");
        text += theme.fg(failed ? "error" : "text", textContent);
        if (parseWarning) {
          text += "\n" + theme.fg("warning", `Structured reply parse issue: ${details.structuredReplyParseError}`);
        }
        return new Text(text, 0, 0);
      },
    }));
  }

  pi.registerTool(defineTool({
    name: "intercom",
    label: "Intercom",
    description: `Send a message to another pi session running on this machine.
Use this to communicate findings, request help, or coordinate work with other sessions.

Target a session by name, full session ID, or the short id shown in parentheses
by "list" (a leading prefix of the ID is enough). Prefer the short id when two
sessions share a name.

Usage:
  intercom({ action: "list" })                    → List active sessions
  intercom({ action: "list-cwd" })                → List sessions in the current working directory
  intercom({ action: "list-cwd", cwd: "/path" })  → List sessions in a specific directory
  intercom({ action: "send", to: "name-or-id", message: "..." })  → Send message
  intercom({ action: "send", cwd: "/path", openProjectPaneIfMissing: true, message: "..." }) → Open a visible Herdr project pane when needed, then send
  intercom({ action: "ask", to: "name-or-id", message: "..." })   → Ask and wait for reply
  intercom({ action: "cancel", messageId: "..." })                 → Request cancellation of a sent message
  intercom({ action: "reply", message: "..." })                      → Reply to the active/single pending ask
  intercom({ action: "pending" })                                      → List unresolved inbound asks
  intercom({ action: "status" })                  → Show connection status`,
    promptSnippet:
      "Use to coordinate with other local pi sessions: list peers, send updates, ask for help, or check intercom connectivity.",

    parameters: Type.Object({
      action: Type.Enum(["list", "list-cwd", "send", "ask", "reply", "pending", "status", "cancel"] as const, { type: "string",
        description: "Action: 'list', 'list-cwd', 'send', 'ask', 'reply', 'pending', 'status', or 'cancel'",
      }),
      to: Type.Optional(Type.String({
        description: "Target session: name, full session ID, or the short id shown in parentheses by 'list' (a leading ID prefix resolves). For send/ask with cwd, omit to target the sole live session in that cwd or the newly opened project-pane session. For 'reply', disambiguates the pending ask.",
      })),
      message: Type.Optional(Type.String({
        description: "Message to send (for 'send', 'ask', or 'reply' action). Maximum 32 KiB encoded as UTF-8.",
        maxLength: INTERCOM_MAX_TEXT_BYTES,
      })),
      attachments: Type.Optional(Type.Array(Type.Object({
        type: Type.Enum(["file", "snippet", "context"] as const, { type: "string" }),
        name: Type.String({ maxLength: INTERCOM_MAX_ATTACHMENT_NAME_BYTES }),
        content: Type.String({ description: "Attachment content; all attachment contents combined may not exceed 64 KiB encoded as UTF-8." }),
        language: Type.Optional(Type.String({ maxLength: INTERCOM_MAX_ATTACHMENT_LANGUAGE_BYTES })),
      }), { maxItems: INTERCOM_MAX_ATTACHMENTS })),
      replyTo: Type.Optional(Type.String({
        description: "Message ID to reply to (for threading or responding to an 'ask')",
      })),
      messageId: Type.Optional(Type.String({
        description: "Message ID for actions that operate on an existing message, such as 'cancel'.",
      })),
      supersedes: Type.Optional(Type.String({
        description: "Previous message ID this send/ask explicitly supersedes. Only works for the same sender and receiver.",
      })),
      retryOf: Type.Optional(Type.String({
        description: "Previous message ID this send/ask is a user-authored retry of. Retries always send a new message ID.",
      })),
      cwd: Type.Optional(Type.String({
        description: "Working directory filter for 'list-cwd'. For send/ask, scopes target lookup to that directory; omit 'to' to target the sole live peer there. Absolute, or relative to the current session's cwd; '.' means the current cwd.",
      })),
      openProjectPaneIfMissing: Type.Optional(Type.Boolean({
        description: "For send/ask with cwd, open a visible Herdr project pane and launch Pi there when no matching live session is connected.",
      })),
      focus: Type.Optional(Type.Boolean({
        description: "For openProjectPaneIfMissing, focus the new Herdr pane. Defaults to true.",
      })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      let connectedClient: IntercomClient;
      try {
        connectedClient = await core.ensureConnected("tool");
      } catch (error) {
        return {
          content: [{ type: "text", text: `Intercom not connected: ${getErrorMessage(error)}` }],
          details: { error: true },
        };
      }

      core.syncPresenceIdentity(ctx.sessionManager.getSessionId());

      const { action, to, message, attachments, replyTo, messageId, supersedes, retryOf, cwd, openProjectPaneIfMissing, focus } = params;

      const inputError = validateIntercomActionInput(action, message, attachments);
      if (inputError) {
        return {
          content: [{ type: "text", text: `Invalid Intercom input for '${action}': ${inputError}` }],
          details: { error: true },
        };
      }

      switch (action) {
        case "list": {
          try {
            const mySessionId = connectedClient.sessionId;
            const sessions = await connectedClient.listSessions();
            const currentSession = sessions.find(s => s.id === mySessionId);
            const otherSessions = sessions.filter(s => s.id !== mySessionId);

            if (!currentSession) {
              return {
                content: [{ type: "text", text: "Current session is missing from intercom session list." }],
                details: { error: true },
              };
            }

            const prefixes = sessionIdPrefixes(sessions);
            const currentSection = `**Current session:**\n${formatSessionListRow(currentSession, currentSession.cwd, true, prefixes.get(currentSession.id)!)}`;
            const otherRows = otherSessions.slice(0, INTERCOM_SUMMARY_MAX_LIST_ROWS)
              .map((session) => formatSessionListRow(session, currentSession.cwd, false, prefixes.get(session.id)!));
            const omitted = Math.max(0, otherSessions.length - otherRows.length);
            const otherSection = otherSessions.length === 0
              ? ["**Other sessions:**", "No other sessions connected."]
              : ["**Other sessions:**", ...otherRows,
                ...(omitted > 0 ? [`… ${omitted} sessions omitted; use list-cwd with a narrower cwd.`] : [])];

            return {
              content: [{ type: "text", text: renderIntercomSummary([currentSection, "", ...otherSection], {
                maxLines: INTERCOM_SUMMARY_MAX_LINES,
                omittedMarker: (count) => `… ${count} session rows omitted; use a narrower query.`,
              }) }],
              details: {},
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to list sessions: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        case "list-cwd": {
          try {
            const mySessionId = connectedClient.sessionId;
            const sessions = await connectedClient.listSessions();
            const currentSession = sessions.find(s => s.id === mySessionId);

            if (!currentSession) {
              return {
                content: [{ type: "text", text: "Current session is missing from intercom session list." }],
                details: { error: true },
              };
            }

            // Default to the current session's cwd; an explicit `cwd` overrides
            // (relative paths resolved against it, "." meaning the current cwd).
            const filterCwd = cwd && cwd !== "."
              ? resolvePath(currentSession.cwd, cwd)
              : currentSession.cwd;

            const otherSessions = sessions.filter(
              s => s.id !== mySessionId && sameCwd(s.cwd, filterCwd),
            );

            // Fail loud: filtering by a directory with no peers while the
            // session's OWN cwd has some otherwise reads as a misleading empty
            // result (common when a caller passes a guessed parent cwd).
            let emptyNote = "No other sessions in this directory.";
            if (otherSessions.length === 0 && !sameCwd(filterCwd, currentSession.cwd)) {
              const here = sessions.filter(
                s => s.id !== mySessionId && sameCwd(s.cwd, currentSession.cwd),
              ).length;
              if (here > 0) {
                emptyNote += ` Your session's cwd is ${truncateIntercomUtf8(currentSession.cwd, 256)} (${here} peer${here === 1 ? "" : "s"} there) — call list-cwd without a cwd argument to list them.`;
              }
            }

            const prefixes = sessionIdPrefixes(sessions);
            const currentSection = `**Current session:**\n${formatSessionListRow(currentSession, currentSession.cwd, true, prefixes.get(currentSession.id)!)}`;
            const otherRows = otherSessions.slice(0, INTERCOM_SUMMARY_MAX_LIST_ROWS)
              .map((session) => formatSessionListRow(session, currentSession.cwd, false, prefixes.get(session.id)!));
            const omitted = Math.max(0, otherSessions.length - otherRows.length);
            const otherSection = otherSessions.length === 0
              ? [`**Other sessions (cwd: ${truncateIntercomUtf8(filterCwd, 256)}):**`, emptyNote]
              : [`**Other sessions (cwd: ${truncateIntercomUtf8(filterCwd, 256)}):**`, ...otherRows,
                ...(omitted > 0 ? [`… ${omitted} sessions omitted; use list-cwd with a narrower cwd.`] : [])];

            return {
              content: [{ type: "text", text: renderIntercomSummary([currentSection, "", ...otherSection], {
                maxLines: INTERCOM_SUMMARY_MAX_LINES,
                omittedMarker: (count) => `… ${count} session rows omitted; use a narrower query.`,
              }) }],
              details: {},
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to list sessions: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        case "cancel": {
          if (!messageId) {
            return {
              content: [{ type: "text", text: "Missing 'messageId' parameter" }],
              details: { error: true },
            };
          }
          try {
            const result = await connectedClient.cancelMessage(messageId);
            const cancellationState = result.cancellationState ?? (result.delivered ? "requested" : "unknown");
            const cancellationLabel = cancellationState === "removed"
              ? "Cancellation removed the queued message"
              : cancellationState === "requested"
                ? "Cancellation requested (the message may already be injected or processed)"
                : cancellationState === "not_cancellable"
                  ? "Message is no longer cancellable"
                  : cancellationState === "wrong_sender"
                    ? "Message cannot be cancelled by this sender"
                    : "Message is unknown or no longer cancellable";
            if (!result.delivered) {
              return {
                content: [{ type: "text", text: `${cancellationLabel} for ${messageId}: ${result.reason ?? "no further details"}` }],
                details: { messageId, delivered: false, cancellationState, reason: result.reason },
              };
            }
            return {
              content: [{ type: "text", text: `${cancellationLabel} for ${messageId}` }],
              details: { messageId, delivered: true, cancellationState },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to cancel message: ${getErrorMessage(error)}` }],
              details: { error: true, messageId },
            };
          }
        }

        case "send": {
          if ((!to && !cwd) || !message) {
            return {
              content: [{ type: "text", text: "Missing 'to' or 'cwd', or missing 'message' parameter" }],
              details: { error: true },
            };
          }
          try {
            if (openProjectPaneIfMissing && !cwd) {
              return {
                content: [{ type: "text", text: "openProjectPaneIfMissing requires a target cwd." }],
                details: { error: true },
              };
            }
            const confirmSend = !replyTo && core.config.confirmSend && ctx.hasUI;
            const attachmentText = attachments?.length ? formatAttachments(attachments) : "";
            if (confirmSend && cwd && openProjectPaneIfMissing) {
              const confirmed = await ctx.ui.confirm(
                "Send message",
                `Send to "${to ?? cwd}":\n\n${message}${attachmentText}`,
              );
              if (!confirmed) {
                return {
                  content: [{ type: "text", text: "Message cancelled by user" }],
                  details: {},
                };
              }
            }
            const target: DeliveryTarget = cwd
              ? await resolveCwdDeliveryTarget(connectedClient, { to, cwd, openProjectPaneIfMissing, focus, signal: _signal })
              : { id: await resolveSessionTarget(connectedClient, to!) ?? to!, label: to! };
            const sendTo = target.id;
            const targetDisplay = target.projectPane ? target.label : to ?? target.label;
            if (sendTo === connectedClient.sessionId) {
              return {
                content: [{ type: "text", text: "Cannot message the current session" }],
                details: { error: true },
              };
            }
            const inferredAsk = replyTo ? null : core.replyTracker.findUniquePendingAskFrom(sendTo);
            const effectiveReplyTo = replyTo ?? inferredAsk?.message.id;
            if (confirmSend && !(cwd && openProjectPaneIfMissing)) {
              const confirmed = await ctx.ui.confirm(
                "Send message",
                `Send to "${targetDisplay}":\n\n${message}${attachmentText}`,
              );
              if (!confirmed) {
                return {
                  content: [{ type: "text", text: "Message cancelled by user" }],
                  details: {},
                };
              }
            }
            const sentAt = Date.now();
            const result = await connectedClient.send(sendTo, {
              text: message,
              attachments,
              replyTo: effectiveReplyTo,
              supersedes,
              retryOf,
            });
            const deliveryDetails = core.outboundDeliveryDetails(result.id, sentAt, result.delivered, result.delivered ? "delivered" : "delivery_failed", result.deliveryState, result.cancellationState);
            if (!result.delivered) {
              const errorText = result.reason ?? "Session may not exist or has disconnected.";
              return {
                content: [{ type: "text", text: `Message to "${targetDisplay}" was not delivered (${core.formatOutboundDelivery(deliveryDetails)}): ${errorText}` }],
                details: { ...deliveryDetails, reason: result.reason },
              };
            }
            core.pi.appendEntry("intercom_sent", {
              to: targetDisplay,
              message: { text: message, attachments, replyTo: effectiveReplyTo, supersedes, retryOf },
              messageId: result.id,
              timestamp: Date.now(),
            });
            if (effectiveReplyTo) {
              core.dismissIncomingAsk(effectiveReplyTo);
            }
            return {
              content: [{
                type: "text",
                text: `${target.projectPane
                  ? `Opened Herdr project pane ${target.projectPane.paneId} for ${target.projectPane.projectRoot} and sent message to ${targetDisplay}`
                  : inferredAsk ? `Reply sent to ${targetDisplay}` : `Message sent to ${targetDisplay}`} (${core.formatOutboundDelivery(deliveryDetails)})`,
              }],
              details: {
                ...deliveryDetails,
                ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
                ...(target.projectPane ? { openedProjectPane: true, paneId: target.projectPane.paneId, projectRoot: target.projectPane.projectRoot } : {}),
              },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to send: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        case "ask": {
          if ((!to && !cwd) || !message) {
            return {
              content: [{ type: "text", text: "Missing 'to' or 'cwd', or missing 'message' parameter" }],
              details: { error: true },
            };
          }

          if (core.hasActiveReplyWaiter()) {
            return {
              content: [{ type: "text", text: "Already waiting for a reply" }],
              details: { error: true },
            };
          }

          if (_signal?.aborted) {
            return {
              content: [{ type: "text", text: "Cancelled" }],
              details: { error: true },
            };
          }
          let replyPromise: Promise<Message> | null = null;
          let deliveryState = "created";
          let questionId: string | null = null;
          let sentAt: number | undefined;

          try {
            if (openProjectPaneIfMissing && !cwd) {
              return {
                content: [{ type: "text", text: "openProjectPaneIfMissing requires a target cwd." }],
                details: { error: true },
              };
            }
            let target: DeliveryTarget;
            if (cwd) {
              target = await resolveCwdDeliveryTarget(connectedClient, { to, cwd, openProjectPaneIfMissing, focus, signal: _signal });
            } else {
              const resolved = await resolveSessionTarget(connectedClient, to!);
              if (!resolved) {
                return {
                  content: [{ type: "text", text: `Session "${to}" is not currently connected. Blocking asks are not queued; use send for a non-blocking mailbox delivery or retry after the session reconnects.` }],
                  details: { error: true },
                };
              }
              target = { id: resolved, label: to! };
            }
            const sendTo = target.id;
            const targetDisplay = target.projectPane ? target.label : to ?? target.label;
            if (_signal?.aborted) {
              return {
                content: [{ type: "text", text: "Cancelled" }],
                details: { error: true },
              };
            }
            if (sendTo === connectedClient.sessionId) {
              return {
                content: [{ type: "text", text: "Cannot message the current session" }],
                details: { error: true },
              };
            }
            if (core.hasActiveReplyWaiter()) {
              return {
                content: [{ type: "text", text: "Already waiting for a reply" }],
                details: { error: true },
              };
            }
            questionId = randomUUID();
            replyPromise = core.waitForReply(sendTo, questionId, _signal, () => connectedClient.cancelAsk(questionId!), () => core.latestDeliveryState(questionId, deliveryState));
            replyPromise.catch(() => undefined);
            sentAt = Date.now();
            const sendResult = await connectedClient.send(sendTo, {
              messageId: questionId,
              text: message,
              attachments,
              replyTo,
              expectsReply: true,
              supersedes,
              retryOf,
            });

            deliveryState = sendResult.delivered ? "delivered" : "delivery_failed";
            const deliveryDetails = core.outboundDeliveryDetails(sendResult.id, sentAt, sendResult.delivered, deliveryState, sendResult.deliveryState, sendResult.cancellationState);
            if (!sendResult.delivered) {
              const errorText = sendResult.reason ?? "Session may not exist or has disconnected.";
              core.rejectReplyWaiter(new Error(`Message to "${targetDisplay}" was not delivered: ${errorText}`));
              if (replyPromise) {
                try {
                  await replyPromise;
                } catch {
                  // The waiter was already rejected above. Keep the delivery failure as the only error here.
                }
              }
              return {
                content: [{ type: "text", text: `Message to "${targetDisplay}" was not delivered (${core.formatOutboundDelivery(deliveryDetails)}): ${errorText}` }],
                details: { error: true, ...deliveryDetails, reason: sendResult.reason },
              };
            }
            core.pi.appendEntry("intercom_sent", {
              to: targetDisplay,
              message: { text: message, attachments, replyTo, supersedes, retryOf },
              messageId: sendResult.id,
              timestamp: Date.now(),
            });
            const replyMessage = await replyPromise;
            const replyText = replyMessage.content.text;
            core.pi.appendEntry("intercom_received", {
              from: targetDisplay,
              message: { text: replyText, attachments: replyMessage.content.attachments },
              messageId: replyMessage.id,
              timestamp: replyMessage.timestamp,
            });
            const deliveryNote = `\n\n[Intercom delivery: ${core.formatOutboundDelivery(deliveryDetails)}]`;
            const boundedReply = renderIntercomModelVisibleMessage(
              `**Reply from ${truncateIntercomUtf8(targetDisplay, 256)}:**\n\n`,
              replyText,
              replyMessage.content.attachments,
              Math.max(1, INTERCOM_MODEL_VISIBLE_CONTEXT_MAX_BYTES - Buffer.byteLength(deliveryNote, "utf8")),
            );
            return {
              content: [{ type: "text", text: `${boundedReply}${deliveryNote}` }],
              details: {
                ...deliveryDetails,
                ...(target.projectPane ? { openedProjectPane: true, paneId: target.projectPane.paneId, projectRoot: target.projectPane.projectRoot } : {}),
                replyMessageId: truncateIntercomUtf8(replyMessage.id, 128),
              },
            };
          } catch (error) {
            core.rejectReplyWaiter(toError(error));
            if (replyPromise) {
              try {
                await replyPromise;
              } catch {
                // The waiter is cleanup-only on this path. The real failure is the one from the outer catch.
              }
            }
            return {
              content: [{ type: "text", text: `Failed: ${getErrorMessage(error)}` }],
              details: {
                error: true,
                ...(questionId ? {
                  ...core.outboundDeliveryDetails(questionId, sentAt ?? Date.now(), false, core.latestDeliveryState(questionId, deliveryState)),
                } : {}),
              },
            };
          }
        }

        case "reply": {
          if (!message) {
            return {
              content: [{ type: "text", text: "Missing 'message' parameter" }],
              details: { error: true },
            };
          }

          try {
            const target = core.replyTracker.resolveReplyTarget({ to, replyTo });
            if (target.from.id === connectedClient.sessionId) {
              return {
                content: [{ type: "text", text: "Cannot message the current session" }],
                details: { error: true },
              };
            }
            const sentAt = Date.now();
            const result = await connectedClient.send(target.from.id, {
              text: message,
              attachments,
              replyTo: target.message.id,
            });
            const deliveryDetails = core.outboundDeliveryDetails(result.id, sentAt, result.delivered, result.delivered ? "delivered" : "delivery_failed", result.deliveryState, result.cancellationState);
            if (!result.delivered) {
              const errorText = result.reason ?? "Session may not exist or has disconnected.";
              if (result.reason === "Session not found") {
                core.dismissIncomingAsk(target.message.id);
              }
              return {
                content: [{ type: "text", text: `Reply to "${target.from.name || target.from.id}" was not delivered (${core.formatOutboundDelivery(deliveryDetails)}): ${errorText}` }],
                details: { ...deliveryDetails, reason: result.reason },
              };
            }
            core.dismissIncomingAsk(target.message.id);
            core.pi.appendEntry("intercom_sent", {
              to: target.from.name || target.from.id,
              message: { text: message, attachments, replyTo: target.message.id },
              messageId: result.id,
              timestamp: Date.now(),
            });
            return {
              content: [{ type: "text", text: `Reply sent to ${target.from.name || target.from.id} (${core.formatOutboundDelivery(deliveryDetails)})` }],
              details: { ...deliveryDetails, replyTo: target.message.id },
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to reply: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        case "pending": {
          const pendingAsks = core.replyTracker.listPending();
          if (pendingAsks.length === 0) {
            return {
              content: [{ type: "text", text: "No unresolved inbound asks." }],
              details: {},
            };
          }

          const now = Date.now();
          const visibleAsks = pendingAsks.slice(0, INTERCOM_SUMMARY_MAX_PENDING_ROWS);
          const lines = visibleAsks.map(({ from, message, receivedAt }) => {
            const preview = previewText(message.content.text, 80) ?? "(no text)";
            const sender = truncateIntercomUtf8(from.name || from.id, 128);
            const messageId = truncateIntercomUtf8(message.id, 128);
            const elapsedSeconds = Math.max(0, Math.floor((now - receivedAt) / 1000));
            return `- ${sender} · ${messageId} · ${elapsedSeconds}s ago · ${preview}`;
          });
          const omitted = Math.max(0, pendingAsks.length - visibleAsks.length);
          return {
            content: [{ type: "text", text: renderIntercomSummary(["**Pending asks:**", ...lines,
              ...(omitted > 0 ? [`… ${omitted} pending asks omitted; use replyTo or to to target one.`] : [])], {
              maxLines: INTERCOM_SUMMARY_MAX_PENDING_ROWS + 2,
              omittedMarker: (count) => `… ${count} pending rows omitted; use replyTo or to to target one.`,
            }) }],
            details: {},
          };
        }

        case "status": {
          try {
            const mySessionId = connectedClient.sessionId;
            const sessions = await connectedClient.listSessions();
            return {
              content: [{
                type: "text",
                text: `**Intercom Status:**\nConnected: Yes\nSession ID: ${mySessionId}\nActive sessions: ${sessions.length}`,
              }],
              details: {},
            };
          } catch (error) {
            return {
              content: [{ type: "text", text: `Failed to get status: ${getErrorMessage(error)}` }],
              details: { error: true },
            };
          }
        }

        default:
          return {
            content: [{ type: "text", text: `Unknown action: ${action}` }],
            details: { error: true },
          };
      }
    },
    renderCall(args, theme) {
      const action = typeof args.action === "string" ? args.action : "intercom";
      const target = typeof args.to === "string" && args.to.trim() ? args.to.trim() : undefined;
      const messagePreview = previewText(args.message, 96);
      const attachmentCount = Array.isArray(args.attachments) ? args.attachments.length : 0;
      let text = theme.fg("toolTitle", theme.bold("intercom "));
      text += theme.fg(action === "ask" ? "warning" : action === "reply" ? "success" : "accent", action);
      if (target) {
        text += " " + theme.fg("muted", "→") + " " + theme.fg("accent", target);
      }
      if (attachmentCount > 0) {
        text += " " + theme.fg("dim", `(${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"})`);
      }
      if (messagePreview) {
        text += "\n  " + theme.fg("dim", messagePreview);
      }
      return new Text(text, 0, 0);
    },
    renderResult(result, { isPartial }, theme, context) {
      if (isPartial) {
        return new Text(theme.fg("warning", "Intercom working..."), 0, 0);
      }
      const details = result.details as { delivered?: boolean; error?: boolean; messageId?: string; reason?: string; deliveryState?: string } | undefined;
      const failed = Boolean(context.isError || details?.error === true || details?.delivered === false);
      let text = failed ? theme.fg("error", "✗ ") : theme.fg("success", "✓ ");
      text += theme.fg(failed ? "error" : "text", firstTextContent(result));
      // Keep the complete ID visible in compact sender output so it can be
      // copied directly into intercom({ action: "cancel", messageId }).
      if (details?.messageId && !context.expanded && !firstTextContent(result).includes(details.messageId)) {
        text += theme.fg("dim", ` (${details.messageId})`);
      }
      if (details?.reason && context.expanded) {
        text += "\n" + theme.fg("dim", `Reason: ${details.reason}`);
      }
      return new Text(text, 0, 0);
    },
  }));
}
