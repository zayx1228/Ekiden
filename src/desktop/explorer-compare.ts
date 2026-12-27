/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { DesktopApi } from "./contracts.js";
import { DiffNavigationController, renderDiff } from "./diff-navigation.js";
import { element, node } from "./elements.js";
import { errorMessage } from "./ui-text.js";

/** Read-only snapshot. Closing or switching worktrees discards pending replies. */
export function mountExplorerCompare(api: Pick<DesktopApi, "compareExplorer">) {
  const dialog = element<HTMLDialogElement>("file-compare");
  const from = element("file-compare-from");
  const to = element("file-compare-to");
  const layout = element<HTMLButtonElement>("compare-split");
  const content = element("compare-content");
  const nav = new DiffNavigationController({
    toolbar: element("compare-navigation"),
    previous: element("compare-previous"),
    next: element("compare-next"),
    position: element("compare-position"),
  });
  let version = 0;
  let split = true;
  let patch = "";

  function render() {
    const index = nav.index;
    const view = renderDiff(patch, split);
    layout.setAttribute("aria-pressed", String(split));
    content.replaceChildren(view.pre);
    nav.reset(view.blocks);
    if (index >= 0) nav.go(index);
  }

  layout.onclick = () => {
    split = !split;
    render();
  };
  element("compare-close").onclick = () => dialog.close();
  dialog.onclose = () => {
    // close is queued. A second comparison may already have opened the dialog.
    if (dialog.open) return;
    version++;
    patch = "";
    content.replaceChildren();
    nav.clear();
  };

  return {
    async open(root: string, path: string, other: string) {
      const current = ++version;
      nav.clear();
      from.textContent = from.title = path;
      to.textContent = to.title = other;
      content.replaceChildren(node("p", t("正在比较…")));
      dialog.showModal();
      try {
        const diff = await api.compareExplorer({ root, path, other });
        if (version !== current || !dialog.open) return;
        if (!diff) content.replaceChildren(node("p", t("两个文件内容相同。")));
        else {
          patch = diff;
          render();
        }
      } catch (error) {
        if (version === current && dialog.open)
          content.replaceChildren(node("p", errorMessage(error)));
      }
    },
    close() {
      if (dialog.open) dialog.close();
    },
  };
}
