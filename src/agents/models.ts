import { t } from "../i18n.js";
import type { AgentStatus, ModelSource, SelectableModel } from "../adapters/types.js";

/** Shared by the settings UI and dispatch. Catalog variants belong to a
 * specific model. Ordinary effort settings also apply to the session default. */
export function canSetEffort(source: ModelSource | undefined, model?: string) {
  return source === "catalog" || (source === "required-catalog" && !!model);
}

export function modelCatalog(status: AgentStatus): SelectableModel[] {
  return status.catalog ?? status.models.map((id) => ({ id, name: id, efforts: [] }));
}

export function catalogChoice(catalog: SelectableModel[], configured?: string) {
  return configured !== undefined
    ? catalog.find(({ id }) => id === configured)
    : (catalog.find((entry) => entry.isDefault) ?? catalog[0]);
}
// Resolve display text only when rendering. Provider effort IDs stay unchanged.
export const effortLabels = new Map<string, Parameters<typeof t>[0]>([
  ["none", "关闭推理"],
  ["off", "关闭推理"],
  ["disabled", "关闭推理"],
  ["minimal", "最小"],
  ["low", "低"],
  ["medium", "中"],
  ["high", "高"],
  ["xhigh", "极高"],
  ["max", "最大"],
  ["ultra", "超高"],
  ["on", "开启"],
  ["enabled", "开启"],
]);

export function effortLabel(id: string) {
  const key = effortLabels.get(id);
  return key ? t(key) : id;
}
