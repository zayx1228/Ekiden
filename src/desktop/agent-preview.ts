import { t } from "../i18n.js";
import { cleaned, previewLabel, previewValue, unsafe } from "../agent-preview.js";
import { effortLabels } from "../agents/models.js";

export { previewLabel, unsafe };

const hiddenValue = "已隐藏";
const modelSegment = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+|\.[vV]?[0-9]+)*$/;
const providerSegment = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?:\.[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)*$/;
const plainEffortWord = /^[a-z]{1,24}$/;

/** Keep plain `provider/model` or multi-segment model IDs with numeric versions,
 * never paths or file names. */
export function previewModel(value: string): string | undefined {
  return previewValue(value, (text) => {
    if (text.length > 200) return false;
    const segments = text.split("/");
    if (segments.length > 3) return false;
    const [provider, ...models] = segments;
    if (!provider) return false;
    if (!models.length) return modelSegment.test(provider);
    return providerSegment.test(provider) && models.every((segment) => modelSegment.test(segment));
  });
}

/** Keep only project-known reasoning levels. Unknown plain words fall back to
 * the default hint; path-like or secret-like values are replaced as a whole. */
export function previewEffort(value: string): string | undefined {
  const text = cleaned(value);
  if (!text) return undefined;
  if (unsafe(text)) return t(hiddenValue);
  if (effortLabels.has(text)) return text;
  return plainEffortWord.test(text) ? undefined : t(hiddenValue);
}
