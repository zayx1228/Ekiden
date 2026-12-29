/// <reference lib="dom" />

import { quotaRemaining, quotaSnapshot } from "../agents/quota.js";
import { isQuotaFailure } from "../run-status.js";
import { t, locale } from "../i18n.js";
import type { AgentProbes } from "../adapters/status.js";
import type { AccountAction, AccountPreferences, AccountProvider } from "../accounts.js";
import type { DesktopAgent, DesktopApi, DesktopSnapshot, LoginResult } from "./contracts.js";
import { element, node } from "./elements.js";
import { LOW_QUOTA_PERCENT, type QuotaReading } from "./quota-remaining.js";

const labels = {
  get primary() {
    return t("主窗口");
  },
  get secondary() {
    return t("次窗口");
  },
  get rolling() {
    return t("5 小时");
  },
  get weekly() {
    return t("周额度");
  },
  get monthly() {
    return t("月额度");
  },
} as Record<string, string>;

function explanation(probe: AgentProbes[string]) {
  if (!probe) return t("尚未读取到这个 Agent 的状态，请刷新。");
  if ("error" in probe) {
    if (probe.quota) return t("已读取订阅额度，模型目录尚未就绪。");
    switch (probe.kind) {
      case "auth":
        return probe.canLogin
          ? t("登录已失效或尚未登录，请重新授权。")
          : t("请先在原工具中登录，再刷新额度。");
      case "permission":
        return t("当前账号没有查询权限，请检查授权范围。");
      case "timeout":
        return t("查询超时，请稍后刷新。");
      case "transport":
        return t("连接失败，请检查网络后刷新。");
      case "rate_limit":
        return t("查询过于频繁，请稍后刷新。");
      case "quota":
        return t("当前额度已用完，请等额度重置。");
      case "configuration":
        return t("请检查项目中的 Agent 配置。");
      case "unavailable":
        return t("无法连接本机工具，请检查安装和版本。");
      default:
        return t("无法读取额度，请检查工具状态后刷新。");
    }
  }
  if (probe.quota.issue) return probe.quota.issue.message;
  if (!probe.authenticated)
    return probe.canLogin
      ? t("请先登录，查看订阅额度。")
      : t("未检测到可用账号，请在原工具中检查登录。");
  if (!probe.quota.windows.length) return t("当前账号没有返回额度数据，请在原工具中查看。");
  if (probe.quota.status === "unknown") return t("只收到了部分额度数据，请稍后刷新。");
}

const loginMessages: Record<Exclude<LoginResult, "completed">, string> = {
  get cancelled() {
    return t("已取消登录。");
  },
  get failed() {
    return t("登录未完成，请检查浏览器授权后重试。");
  },
  get timeout() {
    return t("登录超时，请重新登录。");
  },
  get busy() {
    return t("另一个窗口正在登录，请在完成后刷新。");
  },
  get unavailable() {
    return t("无法启动登录，请检查工具和项目配置后刷新。");
  },
};

function visibleQuota(probe: AgentProbes[string]) {
  return probe && ("error" in probe || probe.authenticated) ? probe.quota : undefined;
}

function quotaCard(agent: DesktopAgent, probe: AgentProbes[string], now: number) {
  const card = node("section");
  card.className = "provider";
  card.append(node("h3", agent.quotaTitle));
  const message = explanation(probe);
  if (message) card.append(node("p", message));
  for (const quota of visibleQuota(probe)?.windows ?? []) {
    const row = node("div");
    row.className = "meter";
    const reset = quota.resetsAt ? Date.parse(quota.resetsAt) : NaN;
    const remaining = quotaRemaining(quota, now);
    const valid = remaining !== undefined;
    if (valid && remaining < LOW_QUOTA_PERCENT) row.dataset.low = "true";
    const name = labels[quota.name] ?? quota.name;
    row.append(
      node("span", name),
      node("strong", valid ? t("{0}% 剩余", Number(remaining.toFixed(1))) : t("等待重置")),
    );
    if (valid) {
      const meter = node("progress");
      meter.max = 100;
      meter.value = remaining;
      meter.setAttribute("aria-label", t("{0} {1}剩余额度", agent.quotaTitle, name));
      row.append(meter);
    }
    if (reset > now)
      row.append(
        node(
          "small",
          t(
            "重置 {0}",
            new Date(reset).toLocaleString(locale, {
              month: "numeric",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            }),
          ),
        ),
      );
    card.append(row);
  }
  return card;
}

export function mountQuota(
  api: Pick<DesktopApi, "quotas" | "loginAgent" | "cancelAgentLogin" | "onLoginCode"> &
    Partial<Pick<DesktopApi, "changeAccount">>,
  current: () => Pick<DesktopSnapshot, "workspace" | "agents">,
  showError: (error: unknown) => void,
  onReading?: (reading: QuotaReading | undefined) => void,
  onAccountChange?: () => void,
  closePanel?: () => void,
) {
  const button = element<HTMLButtonElement>("refresh-quota");
  const panel = element("quota");
  const time = element("quota-time");
  const list = element("quota-list");
  let generation = 0;
  let root = current().workspace?.root ?? null;

  let probes: AgentProbes = {};
  let accounts: AccountPreferences = {};
  let editing:
    { provider: AccountProvider; action: "add" | "rename" | "remove"; id?: string } | undefined;
  let signingIn: { agent: string; status: HTMLElement; cancel: HTMLButtonElement } | undefined;
  let notice: { agent: string; message: string } | undefined;

  function focusAccount(provider: AccountProvider, id?: string) {
    const key = id ?? provider + ":add";
    for (const button of list.querySelectorAll<HTMLButtonElement>("button[data-account]"))
      if (button.dataset.account === key) button.focus();
  }

  function control(text: string, click: () => void) {
    const action = node("button", text);
    action.type = "button";
    action.disabled = !!signingIn;
    action.onclick = click;
    return action;
  }

  async function change(input: AccountAction) {
    if (!api.changeAccount || button.disabled) return;
    const request = generation;
    button.disabled = true;
    list.inert = true;
    try {
      const result = await api.changeAccount(input, root);
      if (request !== generation) return;
      if (typeof result === "string") {
        if (result !== "completed") throw new Error(loginMessages[result]);
        return;
      }
      // Metadata edits never need another round of CLI probes. Keep the
      // original timestamp and readings until the next scheduled refresh.
      accounts = { ...accounts, ...result };
      onAccountChange?.();
      editing = undefined;
      notice = undefined;
      draw();
    } catch (error) {
      if (request === generation) {
        if (input.action === "automatic") draw();
        showError(error);
      }
    } finally {
      button.disabled = false;
      list.inert = false;
      if (request !== generation) void refresh();
    }
  }

  function accountEditor(provider: AccountProvider, row?: { id: string; label: string }) {
    const form = node("form");
    form.className = "account-editor";
    const cancel = control(t("取消"), () => {
      editing = undefined;
      draw();
      focusAccount(provider, row?.id);
    });
    const remove = editing?.action === "remove" && row;
    if (remove) {
      form.append(
        node(
          "p",
          t("从所有项目移除「") +
            row.label +
            t("」？本机登录文件会保留，使用此账号的旧任务可能无法恢复。"),
        ),
      );
      const confirm = control(
        t("确认移除"),
        () => void change({ action: "remove", provider, id: row.id }),
      );
      confirm.className = "account-remove";
      form.append(cancel, confirm);
      form.onsubmit = (event) => event.preventDefault();
      return form;
    }
    const input = node("input");
    input.placeholder = t("账号名称，如 工作账号");
    input.setAttribute("aria-label", t("账号名称"));
    input.maxLength = 32;
    input.required = true;
    input.value = row?.label ?? "";
    input.autocomplete = "off";
    const submit = node("button", row ? t("保存") : t("继续登录"));
    submit.className = "quota-login";
    const message = node("p", row ? "" : t("在浏览器中选择另一个账号。成功后将设为本机首选。"));
    form.append(input, message, cancel, submit);
    form.onkeydown = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        cancel.click();
      }
    };
    form.onsubmit = (event) => {
      event.preventDefault();
      const label = input.value.trim();
      if (!label || /[\p{Cc}\p{Cf}]/u.test(label)) {
        message.textContent = t("请填写有效的账号名称。");
      } else if (
        accounts[provider]?.order.some(
          (item) => item.id !== row?.id && item.label.toLowerCase() === label.toLowerCase(),
        )
      ) {
        message.textContent = t("这个名称已在使用，请换一个名称。");
      } else if (row) void change({ action: "rename", id: row.id, provider, label });
      else void login(provider, { action: "add", provider, label });
    };
    return form;
  }

  function accountGroup(agent: DesktopAgent, provider: AccountProvider, now: number) {
    const pool = accounts[provider]!;
    const group = node("section");
    group.className = "provider accounts";
    const edit = (next: NonNullable<typeof editing>) => {
      editing = next;
      notice = undefined;
      draw();
      list.querySelector<HTMLElement>(".account-editor input, .account-editor button")?.focus();
    };
    const heading = node("div");
    heading.className = "accounts-heading";
    heading.append(node("h3", agent.quotaTitle));
    if (pool.order.length < 12) {
      const add = control(t("＋ 添加账号"), () => edit({ action: "add", provider }));
      add.dataset.account = provider + ":add";
      heading.append(add);
    }
    group.append(heading);
    if (editing?.provider === provider && editing.action === "add")
      group.append(accountEditor(provider));
    if (signingIn?.agent === provider) group.append(signingIn.status, signingIn.cancel);
    if (notice && pool.order.some((row) => row.id === notice?.agent)) {
      const status = node("p", notice.message);
      status.className = "quota-notice";
      status.setAttribute("role", "status");
      group.append(status);
    }
    if (pool.order.length > 1) {
      const automatic = node("label", t("额度用尽自动接力"));
      automatic.className = "account-auto";
      const toggle = node("input");
      toggle.type = "checkbox";
      toggle.setAttribute("role", "switch");
      toggle.checked = pool.automatic;
      toggle.disabled = !!signingIn;
      toggle.onchange = () =>
        void change({ action: "automatic", provider, enabled: toggle.checked });
      automatic.append(toggle);
      group.append(
        automatic,
        node(
          "p",
          pool.automatic
            ? t("新任务从首选账号开始，按顺序接力。")
            : t("仅用首选账号。其他 Agent 仍可接力。"),
        ),
      );
    }
    let priorSpent = true;
    for (const [index, row] of pool.order.entries()) {
      const { id, label } = row;
      const probe = probes[id];
      const card = quotaCard({ ...agent, quotaTitle: label }, probe, now);
      card.className = "account-card";
      if (id !== provider && probe && "error" in probe && probe.kind === "configuration") {
        const message = card.querySelector("p");
        if (message) message.textContent = t("独立登录目录不可用，请检查目录或移除后重新添加。");
      }
      const badge = node(
        "span",
        !index ? t("首选") : pool.automatic ? t("备用 ") + index : t("停用"),
      );
      badge.className = "account-badge";
      if (!index) badge.dataset.primary = "true";
      const quota = visibleQuota(probe);
      const spent =
        (quota && quotaSnapshot(quota, now).exhausted) ||
        (probe && "error" in probe && isQuotaFailure(probe.kind));
      if (spent && (!index || pool.automatic)) {
        badge.textContent = !index ? t("首选 · 已限额") : t("已限额");
        badge.dataset.state = "limited";
      } else if (
        index &&
        pool.automatic &&
        priorSpent &&
        quota?.status === "ok" &&
        probe &&
        !("error" in probe)
      ) {
        badge.textContent = t("可接力");
        badge.dataset.state = "ready";
      }
      if (!spent) priorSpent = false;
      const title = card.querySelector("h3")!;
      title.append(badge);
      if (probe?.canLogin) {
        const signIn = control(
          t("登录"),
          () => void login(provider, { action: "login", provider, id }),
        );
        signIn.className = "quota-login";
        card.append(signIn);
      }
      if (editing?.id === id) {
        card.append(accountEditor(provider, row));
        group.append(card);
        continue;
      }
      const actions = node("div");
      actions.className = "account-actions";
      actions.hidden = true;
      const manage = control(t("管理"), () => {
        actions.hidden = !actions.hidden;
        manage.setAttribute("aria-expanded", String(!actions.hidden));
      });
      manage.className = "account-manage";
      manage.dataset.account = id;
      manage.ariaLabel = t("管理账号 {0}", label);
      manage.setAttribute("aria-expanded", "false");
      title.append(manage);
      if (index)
        actions.append(
          control(t("设为首选"), () => void change({ action: "prefer", provider, id })),
        );
      actions.append(control(t("重命名"), () => edit({ provider, action: "rename", id })));
      if (id !== provider)
        actions.append(control(t("移除"), () => edit({ provider, action: "remove", id })));
      card.append(actions);
      group.append(card);
    }
    return group;
  }

  function draw() {
    const now = Date.now();
    // Only combine identical read-only notices. Keep account controls and real readings separate.
    const notices = new Map<string, { heading: HTMLElement; labels: string[] }>();
    const cards = current().agents.flatMap((agent) => {
      const provider = agent.id as AccountProvider;
      if (api.changeAccount && accounts[provider]) return accountGroup(agent, provider, now);
      const probe = probes[agent.id];
      if (!probe?.canLogin && !visibleQuota(probe)?.windows.length) {
        const message = explanation(probe);
        if (message) {
          const group = notices.get(message);
          if (group) {
            group.labels.push(agent.quotaTitle);
            group.heading.textContent = group.labels.join(" · ");
            return [];
          }
          const heading = node("h3", agent.quotaTitle);
          notices.set(message, { heading, labels: [agent.quotaTitle] });
          const noticeCard = node("section");
          noticeCard.className = "provider";
          noticeCard.append(heading, node("p", message));
          return noticeCard;
        }
      }
      const card = quotaCard(agent, probe, now);
      if (!probe?.canLogin) return card;
      if (signingIn?.agent === agent.id) {
        card.append(signingIn.status, signingIn.cancel);
        return card;
      }
      const action = node("button", t("登录 ") + agent.label);
      action.type = "button";
      action.className = "quota-login";
      action.disabled = !!signingIn;
      action.onclick = () => void login(agent.id);
      if (notice?.agent === agent.id) {
        const status = node("p", notice.message);
        status.className = "quota-notice";
        status.setAttribute("role", "status");
        card.append(status);
      }
      card.append(action);
      return card;
    });
    list.replaceChildren(...cards);
    if (!cards.length && !current().workspace)
      list.append(node("p", t("安装一个本地 Agent 后，在欢迎页重新检测。")));
  }

  async function login(agent: string, change?: AccountAction) {
    if (button.disabled || signingIn || (!change && !probes[agent]?.canLogin)) return;
    editing = undefined;
    const request = generation;
    button.disabled = true;
    notice = undefined;
    const status = node("p", t("请在浏览器中完成授权。"));
    status.className = "quota-waiting";
    status.setAttribute("role", "status");
    const cancel = node("button", t("取消登录"));
    cancel.className = "button";
    cancel.onclick = () => {
      cancel.disabled = true;
      void api.cancelAgentLogin(agent).catch(() => {
        cancel.disabled = false;
        status.textContent = t("取消失败，请重试。");
      });
    };
    signingIn = { agent, status, cancel };
    draw();
    cancel.focus({ preventScroll: true });
    const unsubscribe = api.onLoginCode((value) => {
      if (request !== generation || value.agent !== agent) return;
      status.replaceChildren(t("请在浏览器中核对验证码"), node("code", value.code));
    });
    let result: LoginResult;
    try {
      const outcome = change
        ? await api.changeAccount!(change, root)
        : await api.loginAgent(agent, root);
      result = typeof outcome === "string" ? outcome : "failed";
    } catch {
      result = "failed";
    } finally {
      unsubscribe();
    }
    if (request !== generation) return;
    signingIn = undefined;
    button.disabled = false;
    if (result === "completed") {
      onAccountChange?.();
      status.textContent = t("已登录，正在刷新额度…");
      cancel.remove();
      await refresh(change?.action === "login" ? change.id : agent, change?.action === "add");
    } else {
      notice = { agent, message: loginMessages[result] };
      draw();
    }
  }

  async function refresh(afterLogin?: string, added = false) {
    const cwd = current().workspace?.cwd;
    if ((!afterLogin && panel.hidden) || button.disabled) return;
    if (!current().agents.length && !cwd) {
      time.textContent = "";
      draw();
      return;
    }
    button.disabled = true;
    list.inert = true;
    if (list.childElementCount === 0) time.textContent = t("正在检查登录和额度…");
    const request = generation;
    const requestedAt = Date.now();
    try {
      const reading = await api.quotas(root);
      if (request !== generation) return;
      time.textContent = t(
        "更新于 {0}",
        new Date(reading.checkedAt).toLocaleTimeString(locale, { hour12: false }),
      );
      probes = reading.probes;
      accounts = reading.accounts ?? {};
      editing = undefined;
      if (added && afterLogin) afterLogin = accounts[afterLogin as AccountProvider]?.order[0]?.id;
      if (cwd)
        onReading?.({
          cwd,
          requestedAt,
          windows: new Map(
            Object.entries(probes).map(([id, probe]) => {
              const quota = visibleQuota(probe);
              return [id, quota && quota.status !== "unknown" ? quota.windows : []];
            }),
          ),
        });
      notice =
        afterLogin && probes[afterLogin]?.canLogin
          ? { agent: afterLogin, message: t("授权已结束，仍未检测到登录，请核对所选账号。") }
          : undefined;
      draw();
    } catch (error) {
      if (request === generation) {
        if (list.childElementCount === 0)
          time.textContent = t("无法读取额度，请检查工具状态后刷新。");
        if (afterLogin) {
          onReading?.(undefined);
          time.textContent = t("登录已完成，额度刷新失败，请手动刷新。");
          list.replaceChildren();
        }
        showError(error);
      }
    } finally {
      button.disabled = false;
      list.inert = false;
      // A switch back to the original folder still needs a fresh reading.
      if (request !== generation) void refresh();
    }
  }

  function workspaceChanged() {
    generation++;
    const nextRoot = current().workspace?.root ?? null;
    if (nextRoot !== root && !panel.hidden) {
      if (closePanel) closePanel();
      else panel.hidden = true;
    }
    root = nextRoot;
    if (signingIn) {
      void api.cancelAgentLogin(signingIn.agent).catch(showError);
      signingIn = undefined;
      button.disabled = false;
    }
    notice = undefined;
    probes = {};
    accounts = {};
    editing = undefined;
    onReading?.(undefined);
    list.replaceChildren();
    time.textContent = "";
    void refresh();
  }

  button.onclick = () => void refresh();
  window.setInterval(() => {
    if (!editing) void refresh();
  }, 60_000);
  return {
    refresh,
    workspaceChanged,
    languageChanged() {
      if (!editing) draw();
    },
  };
}
