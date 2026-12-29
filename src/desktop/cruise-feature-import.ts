/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { CruisePreview, DesktopApi } from "./contracts.js";
import { element } from "./elements.js";

type Selection = NonNullable<CruisePreview["featureMap"]>;

function featureText({ items }: Selection) {
  return items
    .map(({ id, objective, dependencies, acceptanceCriteria }) =>
      [
        [id, objective, dependencies.length && t("依赖 {0}", dependencies.join(", "))]
          .filter(Boolean)
          .join(" · "),
        acceptanceCriteria.length === 1
          ? t("验收条件") + " · " + acceptanceCriteria[0]
          : [t("验收条件"), ...acceptanceCriteria.map((criterion) => "• " + criterion)].join("\n"),
      ].join("\n"),
    )
    .join("\n\n");
}

/** Import only the bytes selected in this form. The main process holds the
 * validated snapshot, so editing the source file cannot change the launch. */
export function mountFeatureImport(api: Pick<DesktopApi, "prepareCruise">, refresh: () => void) {
  const host = element("cruise-map");
  const title = element("cruise-map-title");
  const file = element<HTMLInputElement>("cruise-map-file");
  const pick = element<HTMLButtonElement>("cruise-map-pick");
  const remove = element<HTMLButtonElement>("cruise-map-remove");
  const preview = element("cruise-map-preview");
  let token: string | undefined;
  let selected: Selection | undefined;
  let reading = false;
  let rejected = false;
  let generation = 0;

  function reset() {
    generation++;
    token = selected = undefined;
    reading = rejected = false;
    file.value = preview.textContent = title.textContent = "";
    host.hidden = preview.hidden = true;
  }

  async function change(source: File | null) {
    if (!token || pick.disabled) return;
    const request = ++generation;
    const inspected = token;
    reading = true;
    rejected = false;
    selected = undefined;
    refresh();
    try {
      // Bound the read before allocating, then enforce the same limit in main.
      if (source && source.size > 64 * 1024) throw new Error();
      const bytes = source && new Uint8Array(await source.arrayBuffer());
      if (request !== generation) return;
      const result = await api.prepareCruise({ token: inspected, file: bytes });
      if (request !== generation) return;
      if (
        result.token !== inspected ||
        result.featureMap === null ||
        !!source !== !!result.featureMap
      )
        throw new Error();
      selected = result.featureMap;
    } catch {
      if (request === generation) rejected = true;
    } finally {
      if (request === generation) {
        reading = false;
        refresh();
      }
    }
  }
  pick.onclick = () => file.click();
  file.onchange = () => {
    const chosen = file.files?.[0];
    file.value = "";
    if (chosen) void change(chosen);
  };
  remove.onclick = () => void change(null);

  return {
    reset,
    update(project: CruisePreview | undefined, pending: boolean) {
      const next = project?.suite && project.token;
      if (token !== next) {
        // A fresh inspection invalidates the previous reference, even in the
        // same draft. Don't silently start without the user's selected map.
        const stale = !!selected || reading || rejected;
        reset();
        token = next;
        rejected = stale;
      }
      host.hidden = !token;
      file.disabled = pick.disabled = remove.disabled = pending || !token || reading;
      remove.hidden = !selected && !rejected;
      const summary = selected && t("功能清单 · {0} 项", selected.items.length);
      title.textContent = summary || (reading ? t("正在读取…") : t("功能清单 · 最多 64 KiB"));
      preview.hidden = !selected && !rejected;
      preview.dataset.error = String(rejected);
      const text = rejected
        ? t("无法导入功能清单。请核对 JSON、唯一编号、依赖和验收条件。")
        : selected && featureText(selected);
      if (preview.textContent !== (text ?? "")) preview.textContent = text ?? "";
      return {
        summary,
        reading,
        invalid: rejected && !!token,
        id: selected?.id,
        confirmation: summary && text && [summary, text].join("\n"),
      };
    },
  };
}
