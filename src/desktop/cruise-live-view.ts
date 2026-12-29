/// <reference lib="dom" />
import { locale, t } from "../i18n.js";
import { CHANNEL_MESSAGE_LIMIT } from "../cruise-task.js";
import type { CruiseLive, DesktopApi, DesktopCruise, RunDetail } from "./contracts.js";
import { agentMark } from "./agent-option.js";
import type { CruiseDeadlineTarget } from "./cruise-deadline.js";
import { actionButton, iconButton, node } from "./elements.js";
import { errorMessage } from "./ui-text.js";

type LiveTask = Pick<RunDetail, "conversationId" | "live" | "status" | "cancelRequested"> & {
  runId: string;
};
type LiveRun = DesktopCruise | LiveTask;
const scopeOf = (run: LiveRun) => ("cruiseId" in run ? run.cruiseId : run.conversationId);
type Member = CruiseLive["members"][number];

function roleLabel(member: Member, task: boolean) {
  if (member.approval) return t("待授权");
  if (member.inputLimit === "unsupported") return t("不支持即时消息");
  if (member.inputLimit === "paused") return t("暂停接收消息");
  if (member.pending) return t("发送中");
  if (!member.canSteer) return t("未连接");
  return {
    lead: task ? t("主 Agent") : t("协调中"),
    implement: t("执行中"),
    inspect: t("只读分析"),
  }[member.role];
}

function messageRow({ label, text, direction }: CruiseLive["messages"][number]) {
  const row = node("li");
  const from = {
    up: t("{0} → 协调者", label),
    down: t("协调者 → {0}", label),
    user: t("你 → {0}", label),
    missed: t("未能确认送达 · {0}", label),
  };
  row.dataset.direction = direction;
  row.append(node("bdi", from[direction]), node("span", text));
  return row;
}

/** Keep the exact command and action buttons mounted while history refreshes.
 * One writer can ask for at most one approval at a time. */
function commandPrompt(
  box: HTMLElement,
  api: Pick<DesktopApi, "interveneCruise">,
  now: () => number,
  refresh: () => void,
) {
  let key = "";
  let tick: ((time: number) => void) | undefined;
  function clear() {
    key = "";
    tick = undefined;
    box.hidden = true;
    box.replaceChildren();
  }
  function show(cruise: DesktopCruise, member: Member | undefined) {
    const request = member?.approval;
    if (!request || !member) {
      clear();
      return;
    }
    const { cruiseId, runId } = cruise;
    const { attemptId, label } = member;
    const { command, cwd, reason, id, expiresAt } = request;
    const next = JSON.stringify([runId, attemptId, id, command, cwd, expiresAt, locale]);
    if (key === next) return tick;
    key = next;
    const left = node("small");
    const title = node("strong", t("允许 ") + label + t(" 执行这条命令吗？"));
    title.setAttribute("role", "alert");
    const code = node("pre", command);
    code.dir = "ltr";
    code.tabIndex = 0;
    const directory = node("code", cwd);
    directory.dir = "ltr";
    const warning = node("p", t("请核对完整命令和工作目录。命令可能在沙箱外运行。"));
    const actions = node("div");
    const deny = actionButton(t("拒绝"), () => void decide(false));
    const permit = actionButton(t("允许一次"), () => void decide(true), "primary");
    actions.append(left, deny, permit);
    box.hidden = false;
    box.replaceChildren(title, warning);
    if (reason) box.append(node("p", t("Agent 说明 · ") + reason));
    box.append(directory, code, actions);
    let busy = false;
    async function decide(accept: boolean) {
      if (busy || key !== next || !box.contains(actions) || expiresAt <= now()) return;
      busy = deny.disabled = permit.disabled = true;
      try {
        await api.interveneCruise({ cruiseId, runId, attemptId, action: "decide", id, accept });
        if (key === next) left.textContent = t("已提交授权决定。");
      } catch (error) {
        if (key === next) left.textContent = errorMessage(error);
      } finally {
        if (key === next) refresh();
      }
    }
    tick = (time) => {
      if (busy || key !== next) return;
      const seconds = Math.ceil((expiresAt - time) / 1000);
      deny.disabled = permit.disabled = seconds <= 0;
      left.textContent =
        seconds > 0 ? t("{0} 秒后自动拒绝", seconds) : t("这条命令已结束或审批已过期。");
    };
    return tick;
  }
  return { clear, show };
}

/** Reuse the history snapshot and countdown. A draft stays with its recipient
 * through refreshes, never following a replacement agent or a new round. */
export function mountCruiseLive(
  host: HTMLElement,
  api: Pick<DesktopApi, "interveneCruise" | "copy">,
  refresh: () => void,
  now: () => number,
  steerTask?: DesktopApi["steerTask"],
) {
  const box = node("section");
  box.className = "live-command";
  const approval = commandPrompt(box, api, now, refresh);
  const heading = node("h2");
  const people = node("div");
  people.className = "live-members";
  const feed = node("ol");
  feed.setAttribute("role", "log");
  const form = node("form");
  const text = node("textarea");
  text.rows = 1;
  text.required = true;
  const review = node("div");
  review.className = "live-review";
  const choice = node("label");
  const share = node("input");
  share.type = "checkbox";
  const title = node("span");
  const hint = node("small");
  hint.id = host.id + "-review-hint";
  share.setAttribute("aria-describedby", hint.id);
  choice.append(share, title);
  review.append(choice, hint);
  const send = node("button");
  send.type = "submit";
  send.className = "primary";
  const status = node("small");
  status.setAttribute("role", "status");
  form.append(text, review, send);
  const unsent = node("details");
  unsent.className = "live-drafts";
  host.append(box, heading, people, feed, form, status, unsent);

  let current: LiveRun | undefined;
  let target: Member | undefined;
  let sending: symbol | undefined;
  let roster = "";
  let messages = "";

  // Store plain text only. Consent to include it in a review never follows a draft.
  const draftFor = (run: LiveRun, member: Member) => ({
    scope: scopeOf(run),
    runId: run.runId,
    attemptId: member.attemptId,
    label: member.label,
    value: text.value,
  });
  const drafts = new Set<ReturnType<typeof draftFor>>();

  function renderDrafts() {
    const scope = current && scopeOf(current);
    const saved = [...drafts].filter((draft) => draft.scope === scope);
    unsent.hidden = !saved.length;
    if (unsent.hidden) unsent.open = false;
    host.hidden = heading.hidden && unsent.hidden;
    unsent.replaceChildren();
    if (!saved.length) return;
    unsent.append(node("summary", t("未发送的消息 · {0}", saved.length)));
    for (const draft of saved) {
      const row = node("div");
      const copy = actionButton(t("复制"), async () => {
        try {
          await api.copy(draft.value);
          copy.textContent = t("已复制");
        } catch {
          copy.textContent = t("复制失败，重试");
        }
      });
      const remove = iconButton(t("移除草稿"), "X", () => {
        drafts.delete(draft);
        renderDrafts();
      });
      row.append(node("bdi", draft.label), node("span", draft.value), copy, remove);
      unsent.append(row);
    }
  }

  function choose(next?: Member) {
    if (target?.attemptId !== next?.attemptId) {
      const run = current;
      if (run && target && text.value.trim() && !sending) drafts.add(draftFor(run, target));
      const saved =
        run &&
        next &&
        [...drafts].find(
          (draft) =>
            draft.scope === scopeOf(run) &&
            draft.runId === run.runId &&
            draft.attemptId === next.attemptId,
        );
      text.value = saved?.value ?? "";
      if (saved) drafts.delete(saved);
      status.textContent = "";
      share.checked = false;
      sending = undefined;
    }
    target = next;
  }

  function clear() {
    choose();
    current = undefined;
    unsent.replaceChildren();
    unsent.open = false;
    roster = messages = "";
    host.hidden = true;
    people.replaceChildren();
    feed.replaceChildren();
    approval.clear();
  }

  function sync() {
    review.hidden = !!steerTask || target?.role !== "implement";
    text.placeholder = text.ariaLabel = target
      ? t("发给 {0}，仅本次执行有效", target.label)
      : t("选择正在工作的 Agent，发送即时消息");
    text.disabled = !target?.canSteer || !!target.pending || !!sending;
    share.disabled = text.disabled || !!target?.sharingFull;
    title.textContent = target?.sharingFull ? t("本次审查附言已满") : t("附给本轮审查");
    if (target?.sharingFull) share.checked = false;
    const draft = text.value.trim();
    const overLimit = draft.length > CHANNEL_MESSAGE_LIMIT;
    if (overLimit) status.textContent = t("请将消息缩短至 {0} 个字符以内。", CHANNEL_MESSAGE_LIMIT);
    else if (text.ariaInvalid === "true") status.textContent = "";
    text.ariaInvalid = String(overLimit);
    send.disabled = text.disabled || overLimit || !draft;
    send.textContent =
      target?.pending || sending
        ? t("发送中")
        : target && !target.canSteer
          ? t("暂停发送")
          : t("发送");
    for (const button of people.querySelectorAll("button"))
      button.ariaPressed = String(button.value === target?.attemptId);
  }

  text.oninput = sync;
  form.onsubmit = async (event) => {
    event.preventDefault();
    sync();
    if (!current || !target?.canSteer || send.disabled) return;
    const { runId } = current;
    const { attemptId } = target;
    const submitted = draftFor(current, target);
    const ticket = Symbol();
    sending = ticket;
    sync();
    try {
      const message = { runId, attemptId, action: "steer" as const, text: text.value.trim() };
      if ("cruiseId" in current)
        await api.interveneCruise({
          ...message,
          cruiseId: current.cruiseId,
          ...(target.role === "implement" && share.checked && { shareWithReview: true as const }),
        });
      else if (steerTask) await steerTask(message);
      else return;
      if (sending === ticket) {
        text.value = "";
        share.checked = false;
        status.textContent = t("已提交，等待送达。");
      }
    } catch (error) {
      if (sending === ticket) status.textContent = errorMessage(error);
      else {
        drafts.add(submitted);
        if (current && scopeOf(current) === submitted.scope) renderDrafts();
      }
    } finally {
      if (sending === ticket) {
        sending = undefined;
        sync();
        refresh();
      }
    }
  };

  function update(cruise?: LiveRun): CruiseDeadlineTarget[] {
    if (!cruise) {
      clear();
      return [];
    }
    if (!current || current.runId !== cruise.runId || scopeOf(current) !== scopeOf(cruise)) clear();
    current = cruise;
    const live = cruise.status === "running" && !cruise.cancelRequested ? cruise.live : undefined;
    const members = live?.members ?? [];
    const recent = live?.messages ?? [];
    heading.hidden = !members.length && !recent.length;
    people.hidden = !members.length;
    heading.textContent = steerTask ? t("补充要求") : t("本轮协作");
    hint.textContent = t("送达后记入本轮，供审查者核对，可能跨服务商。不会授权命令。");
    // Waiting for approval can temporarily pause a connected member.
    const available = members.filter((m) => m.canSteer);
    choose(
      members.find((m) => m.attemptId === target?.attemptId) ??
        (available.length === 1 ? available[0] : undefined),
    );
    form.hidden = !target && !available.length;
    const identities = JSON.stringify([
      locale,
      heading.hidden,
      members.map((m) => [
        m.attemptId,
        m.label,
        m.mark,
        m.canSteer,
        m.pending,
        roleLabel(m, !!steerTask),
      ]),
    ]);
    if (roster !== identities) {
      roster = identities;
      renderDrafts();
      people.replaceChildren(
        ...members.map((member) => {
          const button = node("button");
          button.type = "button";
          button.value = member.attemptId;
          button.disabled = !member.canSteer;
          button.title = member.canSteer
            ? t("发给 {0}，仅本次执行有效", member.label)
            : t("此 Agent 暂不接收即时消息");
          button.append(
            agentMark({ ...member, id: member.attemptId }),
            node("bdi", member.label),
            node("small", roleLabel(member, !!steerTask)),
          );
          button.onclick = () => {
            if (sending || !member.canSteer || !people.contains(button)) return;
            choose(member);
            renderDrafts();
            sync();
            text.focus();
          };
          return button;
        }),
      );
    }
    const batch = JSON.stringify([locale, recent]);
    if (messages !== batch) {
      messages = batch;
      feed.hidden = !recent.length;
      feed.replaceChildren(...recent.map(messageRow));
      feed.scrollTop = feed.scrollHeight;
      status.textContent = "";
    }
    text.title = t("消息不授予执行命令的权限。");
    sync();
    if (!("cruiseId" in cruise)) return [];
    const tick = approval.show(
      cruise,
      members.find((m) => m.approval),
    );
    return tick ? [{ cruise, update: (_, time) => tick(time) }] : [];
  }
  return { clear, update };
}
