import { accountLabel, projectAccounts, providerOf } from "./accounts.js";
import { previewLabel, unsafe } from "./agent-preview.js";
import { t } from "./i18n.js";
import { knownSpec, matchingSpec } from "./agents/registry.js";
import { cleanExcerpt } from "./run-logs.js";
import type { Run } from "./run.js";

function displayLabel(value: string) {
  // Direction controls can reverse the handoff arrow. Preserve ordinary
  // custom labels, but apply the same short-secret check used for accounts.
  const text = cleanExcerpt(value.replace(/\p{Bidi_Control}/gu, ""))
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  return unsafe(text) ? t("已隐藏") : text;
}

/** Use the configuration captured by this round, even if the desktop now has
 * another project open. A project may replace a built-in with a custom ACP. */
export function agentIdentity(run: Pick<Run, "options">, id: string) {
  const config = run.options?.config;
  const name = config && accountLabel(config, id, previewLabel);
  if (name) return { label: name, mark: providerOf(config, id), quotaId: id };
  const declared = config?.agents?.[id];
  if (declared) {
    const catalog = matchingSpec(id, { kind: "acp", command: declared.command });
    return {
      label: displayLabel(declared.label ?? "") || catalog?.label || id,
      ...(catalog && { mark: id }),
    };
  }
  const account = config && projectAccounts(config).find((row) => row.id === id);
  if (account) {
    const provider = knownSpec(account.provider)?.label ?? account.provider;
    return { label: provider + " · " + previewLabel(account.label), mark: account.provider };
  }
  // Project ACP commands and cruise-only accounts above must never borrow
  // the subscription of a similarly named tool or their parent account.
  const spec = knownSpec(id);
  return spec ? { label: spec.label, mark: id, quotaId: id } : { label: id, quotaId: id };
}

/** Keep ordinary CLI IDs usable for lookup. A pooled ID embeds the
 * profile name, so the whole field must follow the account display rule. */
export function statusAgent(run: Pick<Run, "options">, id: string): string {
  const info = agentIdentity(run, id);
  return info.mark && info.mark !== id ? info.label : displayLabel(id);
}

/** Show a human label, never an undeclared raw agent id. */
export function agentLabel(run: Pick<Run, "options">, id: string): string | undefined {
  const declared = run.options?.config?.agents?.[id];
  if (declared?.label) return displayLabel(declared.label) || undefined;
  const info = agentIdentity(run, id);
  if (declared) return info.mark ? info.label : undefined;
  return info.mark || info.label !== id ? info.label : undefined;
}
