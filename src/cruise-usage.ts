import { locale, translate, type Language } from "./i18n.js";
import type { CruiseUsage } from "./desktop/contracts.js";

/** Only show numbers confirmed by the call records. Keep cache reads
 * separate from the total even on an incomplete receipt. */
export function cruiseUsageLabels(
  usage: CruiseUsage,
  language: Language = locale,
  format = (value: number) => value.toLocaleString(language),
) {
  const t = translate.bind(null, language);
  const { reported, cachedInput, totalComplete, cacheComplete } = usage;
  const labels = [];
  if (totalComplete && reported !== undefined) {
    labels.push(t("本趟上报 {0} Token", format(reported)));
  } else if (reported !== undefined && reported > 0) {
    labels.push(t("用量记录不完整 · 已确认上报 {0} Token", format(reported)));
  } else {
    labels.push(t("用量记录不完整"));
  }
  if (cachedInput !== undefined && cachedInput > 0) {
    const key =
      cacheComplete && totalComplete ? "其中缓存读取 {0}" : "缓存记录不完整 · 已确认读取 {0}";
    labels.push(t(key, format(cachedInput)));
  } else if (!cacheComplete) {
    labels.push(t("缓存读取未完整上报"));
  }
  return labels;
}
