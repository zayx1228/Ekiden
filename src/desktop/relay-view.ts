/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { Handoff, RelayPreview, MountSelection } from "../relay.js";
import type { DesktopApi, DesktopAgent } from "./contracts.js";
import { element, node } from "./elements.js";
import { mountPicker } from "./mount-picker.js";
import { partTitle, relayParts, optionalRelayParts } from "./relay-compose.js";
import { errorMessage } from "./ui-text.js";

interface RelayDraft {
  from: string;
  previous: string;
  readOnly?: boolean;
  project: string;
  recipient: string;
  agents: DesktopAgent[];
  current?: Handoff | undefined;
  apply(value?: Handoff): boolean;
}

/** Keep edits local until the recipient and exact context have been confirmed.
 * Changing the recipient must not bring back any discarded text or skills. */
export function mountRelay(api: Pick<DesktopApi, "relayPreview" | "skills">) {
  const dialog = element<HTMLDialogElement>("relay-dialog");
  const fields = element("relay-fields");
  const recipient = element<HTMLSelectElement>("relay-recipient");
  const read = element<HTMLInputElement>("relay-read");
  const clean = element<HTMLInputElement>("relay-clean");
  const skills = element("relay-skills");
  const tools = element("relay-tools");
  const mcp = element<HTMLDetailsElement>("relay-mcp");
  const mcpStatus = mcp.querySelector("p")!;
  const payload = element<HTMLDetailsElement>("relay-payload");
  const count = element("relay-count");
  const full = payload.querySelector("pre")!;
  const error = element("relay-error");
  const submit = element<HTMLButtonElement>("relay-confirm");
  const reset = element<HTMLButtonElement>("relay-reset");
  let version = 0;
  let draft: RelayDraft | undefined;
  let picker: ReturnType<typeof mountPicker> | undefined;
  let ready = false;
  let rows: ReturnType<typeof field>[] = [];

  let describeTools: (() => void) | undefined;
  function field(title: () => string, text: string, custom = false, include = !!text) {
    const block = node("div");
    const label = node("label");
    const select = node("input");
    select.type = "checkbox";
    select.checked = include;
    const caption = node("span", title());
    label.append(select, caption);
    const input = node("textarea");
    input.ariaLabel = title();
    input.rows = custom ? 7 : Math.min(4, Math.max(2, Math.ceil(text.length / 50)));
    input.value = text;
    input.maxLength = 6000;
    input.hidden = !select.checked;
    input.oninput = update;
    select.onchange = () => {
      input.hidden = !select.checked;
      if (select.checked) input.focus();
      update();
    };
    block.append(label, input);
    return {
      block,
      languageChanged() {
        input.ariaLabel = caption.textContent = title();
      },
      value: () =>
        select.checked && input.value.trim()
          ? (custom ? "" : title() + "\n") + input.value.trim()
          : "",
    };
  }
  function body() {
    return clean.checked
      ? ""
      : rows
          .map((row) => row.value())
          .filter(Boolean)
          .join("\n\n");
  }
  function update() {
    fields.hidden = skills.hidden = payload.hidden = clean.checked;
    const value = body();
    count.textContent = t("交接正文 · {0} / 6000 字", value.length);
    full.textContent = value || t("仅发送输入框中的新消息");
    submit.disabled = !ready || value.length > 6000;
    count.classList.toggle("limit", value.length > 6000);
  }
  function fail(reason: unknown) {
    error.hidden = false;
    error.textContent = errorMessage(reason);
  }
  function display(data: RelayPreview, selection?: MountSelection) {
    if (!rows.length) {
      rows = draft?.current
        ? [field(() => t("自定义交接"), draft.current.body, true)]
        : [
            ...relayParts.flatMap((key) =>
              data[key] || key === "goal" ? [field(() => partTitle(key), data[key] ?? "")] : [],
            ),
            ...optionalRelayParts.flatMap((key) =>
              data[key] ? [field(() => partTitle(key), data[key], false, false)] : [],
            ),
          ];
      fields.replaceChildren(...rows.map((row) => row.block));
    }
    const selected = selection?.filter((ref) =>
      data.skills.some((skill) => skill.id === ref.id && skill.version === ref.version),
    );
    picker = mountPicker(skills, data.skills, selected);
    const cap = data.capabilities;
    const missing = data.missing + (selection?.length ?? 0) - (selected?.length ?? 0);
    describeTools = () => {
      const terminal =
        cap?.shell && cap.shellRequiresApproval
          ? [read.checked ? t("只读时禁用终端") : t("终端命令需逐条审批")]
          : [
              cap?.shell ? t("支持终端") : t("未声明终端支持"),
              !read.checked && (cap?.commandApproval ? t("支持命令审批") : t("未声明命令审批")),
            ];
      tools.textContent = [
        ...terminal,
        cap?.delegate ? t("本轮关闭委派") : t("无委派工具"),
        missing ? t("{0} 个技能不可用，请核对挂载", missing) : "",
      ]
        .filter(Boolean)
        .join(" · ");
    };
    describeTools();
  }
  async function compareTools() {
    if (!mcp.open || !draft) return;
    const { project, previous } = draft;
    const request = version;
    const next = recipient.value;
    mcpStatus.textContent = t("正在读取本地配置…");
    try {
      const result = await api.skills({ target: { project, chat: "" }, refresh: true });
      if (request !== version || !mcp.open) return;
      const servers = (id: string) =>
        new Set(
          result.mcp
            .filter(
              (entry) =>
                entry.agent === id &&
                entry.enabled &&
                !entry.disabled &&
                (!entry.project || entry.project === project),
            )
            .map((s) => s.name),
        );
      const available = servers(next);
      const missing = [...servers(previous)].filter((key) => !available.has(key));
      mcpStatus.textContent = [
        t("接手方已配置 {0} 个服务，实际可用性取决于当前账号。", available.size),
        missing.length ? t("未找到对应配置 · {0}", missing.join(t("、"))) : "",
        result.warnings.length ? t("部分本地配置读取失败。") : "",
      ]
        .filter(Boolean)
        .join(" ");
    } catch (reason) {
      if (request === version) mcpStatus.textContent = errorMessage(reason);
    }
  }
  mcp.ontoggle = () => void compareTools();
  async function load() {
    if (!draft) return;
    const request = ++version;
    void compareTools();
    ready = false;
    error.hidden = true;
    tools.textContent = t("正在整理本地上下文…");
    picker?.lock(true);
    update();
    try {
      const data = await api.relayPreview({ from: draft.from, recipient: recipient.value });
      if (!dialog.open || request !== version) return;
      display(data, picker?.value() ?? draft.current?.mounts);
      ready = true;
      update();
    } catch (reason) {
      if (request === version) fail(reason);
    }
  }
  function apply(value?: Handoff) {
    if (draft?.apply(value)) dialog.close();
    else fail(new Error(t("交接目标或会话已变化，请重新确认。")));
  }
  submit.onclick = () => {
    if (!draft || submit.disabled || !picker) return;
    apply({
      from: draft.from,
      recipient: recipient.value,
      body: body(),
      readOnly: read.checked,
      mounts: clean.checked ? [] : picker.value(),
    });
  };
  reset.onclick = () => apply();
  clean.onchange = update;
  read.onchange = () => {
    if (ready) describeTools?.();
  };
  recipient.onchange = () => void load();
  element("relay-close").onclick = () => dialog.close();
  dialog.onclose = () => {
    version++;
    draft = picker = undefined;
    describeTools = undefined;
    rows = [];
    fields.replaceChildren();
    skills.replaceChildren();
    full.textContent = "";
  };
  function open(input: RelayDraft) {
    if (dialog.open || !input.agents.length) return;
    draft = input;
    recipient.replaceChildren(...input.agents.map((agent) => new Option(agent.label, agent.id)));
    if (input.agents.some((a) => a.id === input.recipient)) recipient.value = input.recipient;
    read.checked = input.readOnly ?? input.current?.readOnly ?? false;
    clean.checked = !!input.current && !input.current.body && !input.current.mounts.length;
    reset.hidden = !input.current;
    mcp.open = false;
    payload.open = false;
    recipient.autofocus = true;
    dialog.showModal();
    dialog.querySelector(".relay-body")?.scrollTo(0, 0);
    void load();
  }
  function languageChanged() {
    if (!dialog.open) return;
    for (const row of rows) row.languageChanged();
    if (ready) describeTools?.();
    picker?.languageChanged();
    if (mcp.open) void compareTools();
    update();
  }
  return { open, languageChanged };
}
