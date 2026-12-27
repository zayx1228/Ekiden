/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { DesktopAgent } from "./contracts.js";
import { node } from "./elements.js";

type AgentIdentity = Pick<DesktopAgent, "id" | "label" | "mark">;
const svgNamespace = "http://www.w3.org/2000/svg";
const initials = new Intl.Segmenter();

export function agentMark({ mark, label, id }: AgentIdentity) {
  const badge = node("span");
  badge.className = "agent-mark";
  badge.setAttribute("aria-hidden", "true");
  if (mark) {
    const svg = document.createElementNS(svgNamespace, "svg");
    const use = document.createElementNS(svgNamespace, "use");
    use.setAttribute("href", "agent-marks.svg#" + mark);
    svg.append(use);
    badge.dataset.mark = mark;
    badge.append(svg);
  } else {
    // Generated content keeps the initial out of native option text and type-ahead.
    const first = initials.segment(label.trim() || id).containing(0)?.segment;
    badge.dataset.initial = first?.toUpperCase() ?? "";
  }
  return badge;
}

function agentOption(agent: AgentIdentity, disabled = false) {
  const option = node("option");
  option.value = agent.id;
  option.disabled = disabled;
  const name = node("span", agent.label);
  name.title = agent.label;
  option.append(agentMark(agent), name);
  return option;
}

/** Both routing surfaces keep unavailable preferences visible without
 * turning them into new choices or silently selecting the first agent. */
export function populateAgentPicker(
  select: HTMLSelectElement,
  agents: readonly AgentIdentity[],
  value: string,
  allowAuto = false,
) {
  const button = node("button");
  button.type = "button";
  button.append(document.createElement("selectedcontent"));
  const choices = agents.map((agent) => agentOption(agent));
  if (allowAuto || !value) {
    const fallback = node("option", allowAuto ? t("自动路由") : t("自动"));
    fallback.value = allowAuto ? "auto" : "";
    fallback.disabled = !allowAuto;
    choices.unshift(fallback);
  }
  if (value && !choices.some((option) => option.value === value))
    choices.push(agentOption({ id: value, label: value + t(" · 未安装") }, true));
  select.replaceChildren(button, ...choices);
  select.value = value;
}
