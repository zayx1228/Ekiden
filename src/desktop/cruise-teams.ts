/// <reference lib="dom" />
import { ACCEPTANCE_MAX_LENGTH, countCodePoints } from "../cruise-task.js";
import { t } from "../i18n.js";
import type { MountSelection } from "../relay.js";
import type { DesktopApi, TeamCatalog, CruiseAssignments } from "./contracts.js";
import type { mountCruiseModels } from "./cruise-models.js";
import { element } from "./elements.js";
import { errorMessage } from "./ui-text.js";
import { mountPicker } from "./mount-picker.js";
import type { CruiseSeed } from "./relay-compose.js";

export interface CruiseTeamDraft {
  orderKey: string;
  id: string;
  revision?: number;
  mounts?: MountSelection;
  acceptance: string;
  assignments: CruiseAssignments;
  needsReview: boolean;
}
type TeamApi = Pick<DesktopApi, "teamCatalog" | "editTeam">;
export function mountCruiseTeams(
  api: TeamApi,
  token: string,
  models: ReturnType<typeof mountCruiseModels>,
  catalog: TeamCatalog,
  seed: CruiseSeed,
  update: () => void,
  retry?: CruiseTeamDraft,
) {
  const dialog = element<HTMLDialogElement>("cruise-dialog");
  const editorSave = element<HTMLButtonElement>("team-editor-save");
  const panel = element("cruise-team-bar");
  const select = element<HTMLSelectElement>("team-picker");
  const mad = element<HTMLInputElement>("cruise-create-mad-run");
  const settings = element<HTMLDetailsElement>("cruise-settings");
  const open = element<HTMLButtonElement>("team-save");
  const form = element<HTMLFormElement>("team-save-form");
  const name = element<HTMLInputElement>("team-name");
  const submit = element<HTMLButtonElement>("team-confirm");
  const cancel = element<HTMLButtonElement>("team-discard");
  const extra = element<HTMLDetailsElement>("team-extras");
  const acceptance = element<HTMLTextAreaElement>("team-acceptance");
  const criteria = element("team-criteria");
  const invalid = element("team-acceptance-error");
  let edited = false;
  const inherit = element<HTMLInputElement>("team-inherit");
  const host = element("cruise-mounts");
  const status = element("team-message");
  const repair = element("team-repair");
  const confirm = element<HTMLInputElement>("team-repair-check");
  function caution(message = "") {
    confirm.checked = false;
    repair.hidden = !message;
    repair.querySelector("span")!.textContent = message;
  }
  confirm.onchange = update;
  let picker: ReturnType<typeof mountPicker>;
  let active = true,
    saving = false;
  const selected = () => catalog.presets.find((team) => team.id === select.value);
  function message(text: string, warning = false) {
    status.textContent = text;
    status.hidden = !text;
    status.classList.toggle("warning", warning);
  }
  function refreshSelect(id = "") {
    select.replaceChildren(
      new Option(t("项目默认"), ""),
      ...(catalog.recent ? [new Option(t("上一趟的分工"), "recent")] : []),
      ...catalog.presets.map(
        (team) => new Option(team.name + (team.unavailable ? t(" · 不可用") : ""), team.id),
      ),
    );
    select.value = id;
  }
  function options() {
    return {
      ...(!inherit.checked && { mounts: picker.value() }),
      ...(acceptance.value.trim() && { acceptance: acceptance.value.trim() }),
    };
  }
  function summary() {
    host.hidden = inherit.checked;
    const count = !catalog.skills.length
      ? ""
      : inherit.checked
        ? t("沿用技能绑定")
        : t("本次挂载 · {0} 个技能", picker.value().length);
    element("team-summary").textContent = count || t("技能");
    extra.hidden = !catalog.skills.length;
    invalid.hidden = countCodePoints(acceptance.value.trim()) <= ACCEPTANCE_MAX_LENGTH;
    invalid.textContent = invalid.hidden
      ? ""
      : t("请将验收条件缩短至 {0} 个字符以内。", ACCEPTANCE_MAX_LENGTH);
    acceptance.ariaInvalid = String(!invalid.hidden);
  }
  function setMounts(refs?: MountSelection, inheritBindings = false) {
    const expected = refs ?? (inheritBindings ? undefined : seed.skills?.filter((s) => s.selected));
    const ids = expected?.filter((ref) =>
      catalog.skills.some((s) => s.id === ref.id && s.version === ref.version),
    );
    picker = mountPicker(host, catalog.skills, ids);
    inherit.checked = !expected;
    element("team-auto-skills").hidden = !catalog.skills.length;
    summary();
    return !!ids && ids.length !== expected?.length;
  }
  function choose(retry?: CruiseTeamDraft, stale = false) {
    const preset = select.value === "recent" ? catalog.recent : selected();
    form.hidden = true;
    message("");
    const value = retry ?? preset;
    const reordered = retry && retry.orderKey !== catalog.orderKey;
    const missing = setMounts(value?.mounts, !!retry || (!!preset && !seed.fromChat));
    caution(
      missing || stale || reordered || retry?.needsReview
        ? t("我已核对当前分工和技能，按此配置继续。")
        : "",
    );
    const warnings = [
      stale ? t("团队已更改，请重新选择。") : "",
      reordered ? t("项目分工已改变，请重新选择各阶段的 Agent。") : "",
      missing ? t("部分技能已更新或归档，请重新勾选需要的技能。") : "",
      preset?.unavailable && !missing ? t("请检查分工，替换不可用的成员或移除失效的候补。") : "",
    ].filter(Boolean);
    if (warnings.length) message(warnings.join(" "), true);
    if (!edited) acceptance.value = value?.acceptance ?? "";
    if (retry) edited = true;
    // Reusing a previous lineup is not consent to restart failed rounds.
    if (!retry && (activeSelection || preset))
      mad.checked = !!preset?.madRun && (activeSelection || select.value !== "recent");
    extra.open = missing;
    summary();
    if (preset || stale || reordered || (retry && Object.keys(retry.assignments).length))
      models.apply(
        reordered
          ? { plan: { agent: -1 }, implement: { agent: -1 }, review: { agent: -1 } }
          : (value?.assignments ?? {}),
      );
    else if (activeSelection) models.apply({});
    activeSelection = true;
    settings.open =
      settings.open ||
      stale ||
      missing ||
      !!retry?.needsReview ||
      reordered === true ||
      models.needsAgent() ||
      !!preset?.unavailable;
    update();
  }
  function lock(locked: boolean) {
    const busy = locked || saving;
    select.disabled =
      open.disabled =
      cancel.disabled =
      name.disabled =
      submit.disabled =
      acceptance.disabled =
      inherit.disabled =
        busy;
    confirm.disabled = busy;
    picker.lock(busy);
    open.disabled = busy || !models.valid() || !valid();
    syncSave();
  }
  function syncSave() {
    submit.disabled = open.disabled || !name.value.trim();
    editorSave.disabled = !seed.editTeam || submit.disabled;
  }
  const valid = () => !saving && invalid.hidden && (repair.hidden || confirm.checked);
  let activeSelection = false;
  select.onchange = () => choose();
  inherit.onchange = host.onchange = summary;
  acceptance.oninput = () => {
    edited = true;
    summary();
    update();
  };
  function actionLabel() {
    syncSave();
    submit.textContent = selected()?.name === name.value.trim() ? t("更新团队") : t("保存");
  }
  open.onclick = () => {
    name.value = selected()?.name ?? "";
    actionLabel();
    form.hidden = false;
    name.focus();
    name.select();
  };
  cancel.onclick = () => {
    form.hidden = true;
    open.focus();
  };
  name.oninput = actionLabel;
  form.onsubmit = (event) => {
    event.preventDefault();
    if (submit.disabled || !valid() || !models.valid() || !name.value.trim()) return;
    const existing = selected();
    const ref =
      existing && (seed.editTeam || existing.name === name.value.trim())
        ? { id: existing.id, revision: existing.revision }
        : undefined;
    const choices = models.assignments();
    saving = true;
    update();
    void api
      .editTeam({
        action: "save",
        token,
        name: name.value.trim(),
        ...(ref && { ref }),
        madRun: mad.checked,
        acceptance: "",
        ...options(),
        ...choices,
      })
      .then(async (saved) => {
        if (!active || !saved) return;
        if (seed.editTeam) {
          dialog.close();
          return;
        }
        const next = await api.teamCatalog({ token });
        if (!active) return;
        catalog = { ...catalog, ...next };
        refreshSelect(saved.id);
        form.hidden = true;
        caution();
        message(t("团队已保存在本机。"));
      })
      .catch((error) => {
        if (active) message(errorMessage(error), true);
      })
      .finally(() => {
        if (active) {
          saving = false;
          update();
        }
      });
  };
  extra.open = false;
  form.hidden = true;
  status.hidden = true;
  acceptance.value = "";
  const wanted = retry?.id ?? seed.teamId ?? (catalog.recent ? "recent" : "");
  const revision = retry?.revision ?? seed.teamRevision;
  const preset = catalog.presets.find((p) => p.id === wanted);
  const stale =
    !!wanted &&
    wanted !== "recent" &&
    (!preset || (revision !== undefined && revision !== preset.revision));
  if (seed.editTeam && stale) throw new Error(t("团队已更改，请重新选择。"));
  criteria.hidden = panel.hidden = extra.hidden = false;
  refreshSelect(stale ? "" : wanted);
  choose(retry, stale);
  if (seed.editTeam) {
    settings.open = true;
    name.value = selected()?.name ?? "";
    form.hidden = false;
    extra.open = true;
    settings.after(criteria);
  }
  function snapshot(): CruiseTeamDraft {
    const revision = selected()?.revision;
    return {
      id: select.value,
      orderKey: catalog.orderKey,
      ...(revision && { revision }),
      assignments: models.snapshot(),
      needsReview: !repair.hidden,
      ...options(),
      acceptance: acceptance.value,
    };
  }
  return {
    valid,
    languageChanged() {
      refreshSelect(select.value);
      picker.languageChanged();
      summary();
    },
    lock,
    options,
    snapshot,
    dispose() {
      active = false;
      if (seed.editTeam) settings.before(criteria);
      criteria.hidden =
        panel.hidden =
        extra.hidden =
        form.hidden =
        status.hidden =
        repair.hidden =
          true;
      host.replaceChildren();
      select.replaceChildren();
      name.value = acceptance.value = "";
    },
  };
}
