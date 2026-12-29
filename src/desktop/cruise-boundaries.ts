/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { CruisePreview, DesktopApi } from "./contracts.js";
import { mountFeatureImport } from "./cruise-feature-import.js";
import { element } from "./elements.js";
import { confirmAction } from "./sheet.js";

/** The controller owns paths, commands and validated feature maps. Launch
 * only references the preview, suite and selected map the user saw. */
export function mountCruiseBoundaries(api: Pick<DesktopApi, "prepareCruise">, refresh: () => void) {
  const separate = element<HTMLInputElement>("cruise-worktree");
  const note = element("cruise-checkout-note");
  const checks = element<HTMLInputElement>("cruise-checks");
  const label = element("cruise-checks-label");
  const hint = element("cruise-checks-hint");
  const limit = element<HTMLInputElement>("cruise-max-rounds");
  const more = element<HTMLDetailsElement>("cruise-more");
  const moreSummary = element("cruise-more-summary");
  const featureImport = mountFeatureImport(api, refresh);
  let selection: ReturnType<typeof featureImport.update> | undefined;
  let previousChecks: boolean | undefined;
  separate.onchange = checks.onchange = limit.oninput = refresh;

  function inspect(preview: CruisePreview) {
    previousChecks = undefined;
    checks.checked = !!preview.suite;
  }
  function update(preview: CruisePreview | undefined, pending: boolean) {
    const busy = !preview || pending;
    separate.disabled = busy;
    note.hidden = !preview || !(separate.checked || preview.dirty);
    note.dataset.warning = String(!!preview?.dirty && !separate.checked);
    note.textContent = separate.checked
      ? t(
          "从 {0} 启动，沿用项目配置，不含未提交改动，不自动合并。",
          preview?.head?.slice(0, 8) ?? "HEAD",
        )
      : t("有未提交改动。请选择独立工作树，或处理后重新检查。");
    limit.disabled = busy;
    const value = limit.value.trim();
    const invalid =
      !!value && (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)));
    limit.ariaInvalid = String(invalid);
    const suite = preview?.suite;
    moreSummary.textContent = suite ? t("功能清单、轮数与协作") : t("轮数上限与实时协作");
    selection = featureImport.update(preview, pending);
    if (selection.id) {
      previousChecks ??= checks.checked;
      checks.checked = true;
    } else if (previousChecks !== undefined) {
      checks.checked = previousChecks;
      previousChecks = undefined;
    }
    checks.disabled = busy || !suite || suite.required || !!selection.id || selection.reading;
    checks.hidden = !suite;
    label.textContent = suite ? t("每轮项目检查") : t("只读审查");
    hint.textContent = !preview
      ? ""
      : !suite
        ? t("未配置项目检查，不能使用功能清单。")
        : selection.id
          ? t("清单中每一项都须通过检查")
          : suite.required
            ? t("项目要求，失败不提交")
            : checks.checked
              ? t("检查失败不提交")
              : t("按需检查，清单项目仍须通过");
    hint.title = suite ? t("功能清单中的每一项都必须通过项目检查。") : "";
    return {
      invalid,
      mapBlocked: selection.reading || selection.invalid,
      mapSummary: selection.invalid ? t("请重新导入或移除功能清单。") : selection.summary,
      roundLimit: !invalid && value ? t("最多 {0} 轮", value) : "",
      needsWorktree: !!preview?.dirty && !separate.checked,
    };
  }

  function selections({ suite }: CruisePreview) {
    return {
      ...(separate.checked && { worktree: true }),
      ...(limit.value.trim() && { maxRounds: Number(limit.value) }),
      ...(selection?.id && { featureMapId: selection.id }),
      ...(suite && { suiteDigest: suite.digest, ...(checks.checked && { requireChecks: true }) }),
    };
  }
  function confirm(preview: CruisePreview, recover: boolean) {
    const { suite, recoveryCommands } = preview;
    const commands = [
      suite &&
        [
          checks.checked ? t("每轮必须通过项目检查") : t("按需运行项目检查"),
          suite.commands,
          !checks.checked && t("功能清单中的每一项都必须通过项目检查。"),
        ]
          .filter(Boolean)
          .join("\n"),
      recover &&
        recoveryCommands?.evidence &&
        [t("补充验证"), recoveryCommands.evidence].join("\n"),
      (separate.checked || recover) &&
        recoveryCommands?.setup &&
        [t("准备独立工作树"), recoveryCommands.setup].join("\n"),
    ].filter(Boolean);
    if (!commands.length) return;
    return confirmAction(
      selection?.id ? t("核对命令与功能清单") : t("核对命令"),
      [
        [preview.cwd, preview.branch, separate.checked && t("独立工作树")]
          .filter(Boolean)
          .join(" · "),
        ...commands,
        t("实施、修复或复审后可能重复运行。请核对命令和目录。"),
        selection?.confirmation,
      ]
        .filter(Boolean)
        .join("\n\n"),
      t("确认并开始巡航"),
    );
  }
  return {
    inspect,
    update,
    selections,
    confirm,
    snapshot: () => ({ limit: limit.value, worktree: separate.checked }),
    reset(saved?: { limit: string; worktree: boolean }) {
      featureImport.reset();
      previousChecks = selection = undefined;
      checks.checked = false;
      separate.checked = saved?.worktree ?? false;
      limit.value = saved?.limit ?? "";
      more.open = !!limit.value;
    },
  };
}
