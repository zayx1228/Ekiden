import { t } from "../i18n.js";
import type { DesktopApi } from "./contracts.js";
import { undoResult } from "./undo-view.js";
import { editTool } from "./tool-view.js";
import { feedback } from "./profile-view.js";
import { protect, type ResultContext } from "./protection-view.js";
import { overflowMenu, type MenuAction } from "./sheet.js";

export function resultActions(
  api: DesktopApi,
  item: ResultContext,
  trial = false,
  changed?: Parameters<typeof feedback>[2],
  handoff: MenuAction[] = [],
) {
  const items: MenuAction[] = [
    [t("保护这次修复"), "ShieldCheck", () => protect(api, item)],
    [t("使用反馈"), "Check", () => feedback(api, item.id, changed)],
  ];
  if (!trial) items.splice(1, 0, [t("以后照这样做"), "Repeat2", () => editTool(api, item.id)]);
  if (item.commit) items.push([t("撤销这项需求"), "RotateCcw", () => undoResult(api, item.id)]);
  return overflowMenu(t("成果操作"), [...handoff, ...items], item.commit ? "button" : "copy-reply");
}
