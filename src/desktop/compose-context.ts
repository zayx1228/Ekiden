/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { Handoff } from "../relay.js";
import type { DesktopApi, DesktopSnapshot, RunDetail, TeamSelection } from "./contracts.js";
import { formatCruiseDeadline } from "./cruise-deadline.js";
import { element } from "./elements.js";
import { composeRelay, cruiseIntent, type CruiseSeed } from "./relay-compose.js";
import { mountRelay } from "./relay-view.js";

interface Context {
  key: string;
  turn: RunDetail | undefined;
  desktop: DesktopSnapshot;
  current: Handoff | undefined;
  team: TeamSelection | undefined;
  disabled: boolean;
  unsaved: boolean;
}

export function mountComposeContext(
  api: DesktopApi,
  options: {
    context(): Context;
    apply(value?: Handoff): void;
    closeRouting(): void;
    openCruise(seed: CruiseSeed): void;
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
  const primary = element<HTMLSelectElement>("primary-agent");
  const { open, languageChanged } = mountRelay(api);
  function show(recipient?: string) {
    const { key, turn, desktop, current, disabled } = options.context();
    if (!turn || disabled) return;
    options.closeRouting();
    const selected =
      primary.value === "auto" ? (turn.actualPrimary ?? turn.primary) : primary.value;
    open({
      from: turn.id,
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
        options.apply(value);
        return true;
      },
    });
  }
  edit.onclick = start.onclick = () => show();
  let loading = 0;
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
    const { turn, current, disabled, desktop, team } = options.context();
    const possible = !!turn && !disabled && desktop.agents.length > 0;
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
    const intent = !disabled && cruiseIntent(input.value);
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
    languageChanged,
    fromReply: (from: string) => void create(from).catch(options.onError),
  };
}
