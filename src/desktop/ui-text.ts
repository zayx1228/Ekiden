import { t } from "../i18n.js";
import type { Phase } from "../run.js";
import type { Status } from "../run-status.js";

export const errorMessage = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,
    "",
  );

export function folderName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function compactPath(path: string) {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  const separator = path.includes("\\") ? "\\" : "/";
  return parts.length > 3 ? "…" + separator + parts.slice(-2).join(separator) : path;
}

/** Use only as much of each path as needed to tell projects apart. */
export function projectNames(projects: readonly { cwd: string }[]) {
  const paths = projects.map(({ cwd }) => cwd.split(/[\\/]/).filter(Boolean));
  const counts = new Map<string, number>();
  const names = paths.map((parts) =>
    parts.map((_, depth) => {
      const suffix = parts.slice(-1 - depth).join("/");
      counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
      return suffix;
    }),
  );
  return new Map(
    projects.map(({ cwd }, index) => [
      cwd,
      names[index]!.find((suffix) => counts.get(suffix) === 1) ?? cwd,
    ]),
  );
}

export const planIntro = () => t("请根据下方方案实施，经检查和独立审查后停下。保留原有约束。");

export function chatTitle(text: string) {
  // A quoted plan begins with a fixed instruction and a section label.
  if (text.startsWith(planIntro() + "\n\n")) text = text.split("\n", 4)[3]?.trim() || text;
  return text.trim().split(/\r?\n/, 1)[0]?.slice(0, 100) || t("新会话");
}

export function phaseLabel(phase?: Phase) {
  if (phase === "plan") return t("规划");
  if (phase === "review") return t("审查");
  if (phase === "repair") return t("修复");
  if (phase === "test" || phase === "retest") return t("验证");
  if (phase === "commit") return t("本地提交");
  if (phase === "done") return t("下一轮");
  return t("执行");
}

export const tableScrollLabel = "表格，可横向滚动";

export const statusLabels: Record<Status, string> = {
  get running() {
    return t("运行中");
  },
  get succeeded() {
    return t("已完成");
  },
  get unverified() {
    return t("待验证");
  },
  get failed() {
    return t("执行失败");
  },
  get blocked() {
    return t("已阻塞");
  },
  get cancelled() {
    return t("已取消");
  },
};
