import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { operationLabel } from "./lifecycle.js";
import type { AgentState } from "./types.js";
import type { ToolDetails } from "./output-projections.js";

export function renderCall(action: string, target: string | undefined, theme: Theme, meta?: string): Text {
  let output = theme.fg("toolTitle", theme.bold("herd")) + theme.fg("dim", " › ") + theme.fg("muted", action);
  if (target) output += ` ${theme.fg("accent", target)}`;
  if (meta) output += `\n${theme.fg("dim", `  ${meta}`)}`;
  return new Text(output, 0, 0);
}

export function stateMark(state: AgentState, theme: Theme): string {
  switch (state) {
    case "done": return theme.fg("success", "✓");
    case "idle": return theme.fg("success", "○");
    case "working": return theme.fg("warning", "◆");
    case "starting": return theme.fg("warning", "◌");
    case "blocked": return theme.fg("warning", "!");
    case "closing": return theme.fg("muted", "◇");
    case "failed": return theme.fg("error", "×");
    case "interrupted": return theme.fg("warning", "Ⅱ");
    default: return theme.fg("dim", "?");
  }
}

function elapsedSince(value: string | undefined): string {
  if (!value) return "--:--";
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export function renderResult(result: any, options: { expanded: boolean; isPartial?: boolean }, theme: Theme): Text | Container {
  const details = result.details as ToolDetails | undefined;
  if (options.isPartial) {
    const raw = String(result.content?.[0]?.text ?? "Working").replace(/…/g, "");
    return new Text(`${theme.fg("warning", "◌")} ${theme.fg("muted", raw)}`, 0, 0);
  }
  if (details?.agents) {
    const profiles = details.profiles ?? [];
    if (details.agents.length === 0) {
      const suffix = profiles.length > 0 && options.expanded ? `\n${theme.fg("dim", `profiles  ${profiles.join(" · ")}`)}` : "";
      return new Text(`${theme.fg("dim", "○")} ${theme.fg("muted", "No managed agents")}${suffix}`, 0, 0);
    }
    let output = theme.fg("muted", `${details.agents.length} managed agent${details.agents.length === 1 ? "" : "s"}`);
    for (const agent of details.agents) {
      const mode = agent.persistent ? "persistent" : "ephemeral";
      output += `\n${theme.fg("dim", "┌─")} ${stateMark(agent.state, theme)} ${theme.fg("accent", agent.name)} ${theme.fg("muted", agent.state)} ${theme.fg("dim", `· ${mode} · ${elapsedSince(agent.activeOperation?.startedAt ?? agent.createdAt)}`)}`;
      output += `\n${theme.fg("dim", "└─")} ${theme.fg("dim", options.expanded ? `${agent.role} · ${agent.paneId}${agent.task ? ` · ${agent.task.slice(0, 80)}` : ""}` : "working timer / context available in expanded view")}`;
    }
    if (options.expanded && profiles.length > 0) output += `\n${theme.fg("dim", `profiles  ${profiles.join(" · ")}`)}`;
    return new Text(output, 0, 0);
  }
  const agent = details?.agent;
  const state = agent?.state ?? (details?.action === "close" ? "done" : "idle");
  const label = agent?.name ?? details?.action ?? "done";
  let output = `${stateMark(state, theme)} ${theme.fg("accent", label)}`;
  if (agent) output += ` ${theme.fg("muted", agent.state)} ${theme.fg("dim", `· ${agent.persistent ? "persistent" : "ephemeral"}`)}`;
  const operation = details?.operation ?? agent?.activeOperation;
  if (operation) output += ` ${theme.fg("dim", `· ${operationLabel(operation)}`)}`;
  if (details?.message) {
    const message = details.message.length > 160 ? `${details.message.slice(0, 157)}...` : details.message;
    output += `\n${theme.fg("dim", `  ${message}`)}`;
  }
  if (!options.expanded || !details?.report) return new Text(output, 0, 0);
  const container = new Container();
  container.addChild(new Text(output, 0, 0));
  container.addChild(new Markdown(details.report.raw, 0, 0, getMarkdownTheme()));
  return container;
}
