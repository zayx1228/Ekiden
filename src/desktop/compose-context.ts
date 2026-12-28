/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { ComposerDraft } from "./composer-toolbar.js";
import type { Handoff } from "../relay.js";
import type { DesktopApi, DesktopSnapshot, RunDetail, TeamSelection } from "./contracts.js";
import { formatCruiseDeadline } from "./cruise-deadline.js";
import { element } from "./elements.js";
import {
  composeImplementation,
  composeRelay,
  cruiseIntent,
  type CruiseSeed,
} from "./relay-compose.js";
import { mountRelay } from "./relay-view.js";
import { planIntro } from "./ui-text.js";

interface Context {
  key: string;
  turn: RunDetail | undefined;
  desktop: DesktopSnapshot;
  current: Handoff | undefined;
  reference: ComposerDraft["reference"];
  team: TeamSelection | undefined;
  disabled: boolean;
  intent: ComposerDraft["intent"];
  unsaved: boolean;
}

export function mountComposeContext(
  api: DesktopApi,
  options: {
    context(): Context;
    apply(value?: Handoff): void;
    closeRouting(): void;
    openCruise(seed: CruiseSeed): void;
    implement(text: string): void;
    editReference(body?: string): void;
    reviewer(): string | undefined;
    onError(reason: unknown): void;
  },
) {
  const strip = element("composer-context");
  const edit = element<HTMLButtonElement>("edit-relay");
  const start = element<HTMLButtonElement>("start-relay");
  const label = element("relay-label");
  const suggest = element<HTMLButtonElement>("suggest-cruise");
  const suggestText = element("suggest-cruise-label");
  const input = element<HTMLTextAreaElement>("task");
  const limit = input.maxLength;
  const quote = element<HTMLButtonElement>("quote-plan");
  const reference = element("task-reference");
  const editor = element<HTMLTextAreaElement>("task-reference-body");
  const remove = element<HTMLButtonElement>("remove-task-reference");
  const primary = element<HTMLSelectElement>("primary-agent");
  const { open, languageChanged } = mountRelay(api);
  function show(recipient?: string, review = false) {
    const { key, turn, desktop, current, disabled, intent } = options.context();
    if (!turn || disabled) return;
    options.closeRouting();
    const selected =
      primary.value === "auto" ? (turn.actualPrimary ?? turn.primary) : primary.value;
    open({
      from: turn.id,
      ...((review || (intent === "discuss" && !current)) && { readOnly: true }),
      project: desktop.projects.find((p) => p.current)?.root ?? "",
      previous: turn.actualPrimary ?? turn.primary,
      agents: desktop.agents,
      current,
      recipient: recipient ?? current?.recipient ?? selected,
      apply(value) {
        const next = options.context();
        if (
          next.key !== key ||
          next.turn?.id !== turn.id ||
          next.disabled ||
          (value && !next.desktop.agents.some((a) => a.id === value.recipient))
        )
          return false;
        if (review && value && !input.value.trim()) {
          input.value = t("请独立复核以上方案与现有改动，按风险列出问题和验证建议。");
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        options.apply(value);
        return true;
      },
    });
  }
  edit.onclick = start.onclick = () => show();
  quote.onclick = () => void pass("implement").catch(options.onError);
  editor.oninput = () => options.editReference(editor.value);
  remove.onclick = () => {
    options.editReference();
    input.focus();
  };
  let loading = 0;
  async function pass(role: "implement" | "review" | "other") {
    const { key, turn, desktop, current, disabled, intent } = options.context();
    if (!turn || turn.status !== "succeeded" || disabled) return;
    if (role === "review") {
      const preferred = options.reviewer();
      const agent =
        desktop.agents.find((a) => a.id === preferred) ??
        desktop.agents.find((a) => a.id !== turn.actualPrimary);
      return show(current?.recipient ?? agent?.id, true);
    }
    if (current || role === "other") return show();
    const id = ++loading;
    const preview = await api.relayPreview({ from: turn.id });
    const next = options.context();
    if (
      id !== loading ||
      key !== next.key ||
      next.current ||
      next.intent !== intent ||
      next.disabled ||
      turn.id !== next.turn?.id
    )
      return;
    const body = composeImplementation(preview);
    if (!body) throw new Error(t("请在输入框里补充要实施的目标。"));
    options.implement(planIntro() + "\n\n" + body);
  }
  async function create(from?: string, phrase = "") {
    const { key, current, turn, unsaved, team } = options.context();
    if (unsaved) throw new Error(t("请先保存工作区中的文件再交给巡航。"));
    const id = ++loading;
    const intent = cruiseIntent(phrase);
    const revised = current && from === current.from ? current : undefined;
    if (current && from && current.from !== from)
      throw new Error(t("请先确认或清除输入框中的交接设置，再选择其他回复。"));
    const preview = from ? await api.relayPreview({ from }) : undefined;
    const next = options.context();
    if (
      key !== next.key ||
      id !== loading ||
      (phrase && phrase !== input.value) ||
      next.current !== current ||
      next.team !== team ||
      next.turn?.id !== turn?.id
    )
      return;
    if (next.unsaved) throw new Error(t("请先保存工作区中的文件再交给巡航。"));
    if (
      revised?.mounts.some(
        (ref) =>
          !preview?.skills.some((skill) => skill.id === ref.id && skill.version === ref.version),
      )
    )
      throw new Error(t("技能已变化，请重新选择后再发送。"));
    const body = revised?.body ?? (preview ? composeRelay(preview) : "");
    const selected = preview?.skills.map((skill) => ({
      ...skill,
      selected: revised
        ? revised.mounts.some((ref) => ref.id === skill.id && ref.version === skill.version)
        : skill.selected,
    }));
    options.closeRouting();
    options.openCruise({
      ...intent,
      ...(from && { draftKey: "reply:" + from }),
      ...(!revised && team && { teamId: team.id, teamRevision: team.revision }),
      task: [
        ...(revised?.readOnly ? [t("只读检查，禁止更改文件和运行会写入的命令。")] : []),
        body,
        phrase,
      ]
        .filter(Boolean)
        .join("\n\n"),
      ...(preview &&
        selected && {
          skills: selected,
          fromChat: true,
          customHandoff: !!revised,
          fromWorktree: preview.fromWorktree,
        }),
    });
  }
  suggest.onclick = () =>
    void create(options.context().turn?.id, input.value).catch(options.onError);
  function update() {
    const {
      turn,
      current,
      disabled,
      desktop,
      team,
      intent: mode,
      reference: ref,
    } = options.context();
    quote.hidden =
      mode !== "deliver" ||
      !!ref ||
      turn?.mode !== "agent" ||
      turn.status !== "succeeded" ||
      !!turn.light ||
      !!turn.fork?.pending;
    quote.disabled = disabled;
    if (!quote.hidden)
      element("intent-note").textContent = t("未带入上文，独立审查后停下，不提交。");
    reference.hidden = !ref;
    if (!ref) reference.querySelector("details")!.open = false;
    element("task-reference-label").textContent =
      ref?.kind === "revision" ? t("已引用原要求 · 查看与编辑") : t("已引用方案 · 查看与编辑");
    const body = ref?.body ?? "";
    if (editor.value !== body) editor.value = body;
    editor.disabled = remove.disabled = disabled;
    editor.maxLength = Math.max(0, limit - input.value.length - (input.value ? 2 : 0));
    input.maxLength = body ? Math.max(0, limit - body.length - 2) : limit;
    input.required = ref?.kind !== "plan";
    const possible = !!turn && !disabled && mode !== "deliver" && desktop.agents.length > 0;
    const switching =
      primary.value !== "auto" && primary.value !== (turn?.actualPrimary ?? turn?.primary);
    edit.hidden = !possible || (!switching && !current);
    start.hidden = !possible || !edit.hidden;
    label.textContent = current
      ? current.readOnly
        ? t("已编辑交接 · 只读请求")
        : t("已编辑交接")
      : t("交接预览");
    if (team && current) label.textContent += " · " + t("本轮暂停团队");
    const intent = !disabled && !ref && cruiseIntent(input.value);
    suggest.hidden = !intent;
    if (intent)
      suggestText.textContent =
        t("交给巡航") +
        " · " +
        (intent.until ? formatCruiseDeadline(intent.until) : intent.duration);
    strip.hidden = edit.hidden && suggest.hidden;
    return !!current && (current.from !== turn?.id || current.recipient !== primary.value);
  }
  return {
    update,
    show,
    pass: (role: "implement" | "review" | "other") => void pass(role).catch(options.onError),
    languageChanged,
    fromReply: (from: string) => void create(from).catch(options.onError),
  };
}
