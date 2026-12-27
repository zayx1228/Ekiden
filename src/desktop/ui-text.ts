import { t } from "../i18n.js";
import type { Status } from "../run-status.js";

export const errorMessage = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,
    "",
  );

export function folderName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function chatTitle(text: string) {
  return text.trim().split(/\r?\n/, 1)[0]?.slice(0, 100) || t("新会话");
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
