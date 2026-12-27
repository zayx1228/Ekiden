import { t } from "../i18n.js";
import { clean, resemblesProviderToken } from "../run-logs.js";
import { effortLabels } from "../agents/models.js";

const hiddenValue = "已隐藏";

// Candidate fields cross into the renderer as display data only. Use compact
// positive formats rather than an ever-growing list of path/credential/file
// patterns: simple Chinese/English labels, provider/model identifiers with
// numeric versions, and project-known reasoning levels. Recognized credential
// fields and prefixes are hidden as a whole regardless of value length; any
// other value outside the allowlists is also replaced before leaving the main
// process.
const secretLike =
  /authorization|bearer|api[-_ ]?key|apikey|access[-_ ]?token|refresh[-_ ]?token|auth[-_ ]?token|client[-_ ]?secret|private[-_ ]?key|password|passwd|credential|(?:^|[^a-z0-9])(?:auth|token|key|secret)(?=$|[^a-z0-9])/i;
// CamelCase compound fields such as `apiToken` are suffixes, not plain words;
// keep lowercase ordinary words like `apitoken` out of this match.
const compoundFieldLike = /[a-z0-9](?:Token|TOKEN|Key|KEY|Secret|SECRET)(?=$|[^A-Za-z0-9])/;
// The known `apiToken` field is recognized in any casing only when followed by
// a value, so a standalone unknown effort word remains a plain word. Keep this
// scoped to `apiToken` so words ending in `key` such as Monkey stay visible.
const apiTokenValueLike = /apitoken(?=$|[^a-z0-9])(?:[ \t]+|[ \t]*[:=][ \t]*)\S/i;
// Basic is only an auth scheme when followed by a credential-like value, so
// model IDs such as `provider/basic-v2.1` and ordinary labels stay visible.
const basicAuthLike =
  /(?:^|[^A-Za-z0-9])[Bb][Aa][Ss][Ii][Cc][ \t]+(?![A-Z]?[a-z]+(?:$|[^A-Za-z0-9]))[A-Za-z0-9+/=]{4,}(?=$|[^A-Za-z0-9+/=])/;

const shortSlashLabel = /^[\p{Script=Han}]+[/／][\p{Script=Han}]+$/u;
// Hyphens join simple words and dots only introduce numeric versions, so
// flags, file extensions, underscores and arbitrary punctuation never fit.
const labelWord = /^[\p{Script=Han}A-Za-z0-9]+(?:-[\p{Script=Han}A-Za-z0-9]+|\.[vV]?[0-9]+)*$/u;
const modelSegment = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+|\.[vV]?[0-9]+)*$/;
const providerSegment = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?:\.[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)*$/;
const plainEffortWord = /^[a-z]{1,24}$/;

function cleaned(value: string): string | undefined {
  const text = clean(value).trim();
  return text ? text : undefined;
}

export function unsafe(value: string): boolean {
  return (
    secretLike.test(value) ||
    compoundFieldLike.test(value) ||
    apiTokenValueLike.test(value) ||
    basicAuthLike.test(value) ||
    resemblesProviderToken(value)
  );
}

/** One minimal public projection for labels, models and efforts. */
function previewValue(value: string, allowed: (text: string) => boolean): string | undefined {
  const text = cleaned(value);
  if (!text) return undefined;
  return unsafe(text) || !allowed(text) ? t(hiddenValue) : text;
}

function labelTokenAllowed(token: string, last: boolean): boolean {
  if (labelWord.test(token)) return true;
  if (!last) return false;
  const close = token.at(-1);
  if (close !== ")" && close !== "）") return false;
  const openAt = token.indexOf(close === ")" ? "(" : "（");
  if (openAt < 0) return false;
  const prefix = token.slice(0, openAt);
  return (!prefix || labelWord.test(prefix)) && labelWord.test(token.slice(openAt + 1, -1));
}

/** Keep ordinary labels, including short Chinese `开发/审查` pair labels. */
function previewLabelValue(value: string): string | undefined {
  return previewValue(value, (text) => {
    if (shortSlashLabel.test(text)) return true;
    const tokens = text.split(" ");
    return (
      tokens.every((token) => token.length > 0) &&
      tokens.every((token, index) => labelTokenAllowed(token, index === tokens.length - 1))
    );
  });
}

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

export function previewLabel(value: string, fallback: string): string {
  return previewLabelValue(value) ?? previewLabelValue(fallback) ?? t("未命名 Agent");
}
