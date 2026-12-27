import { t } from "./i18n.js";
import { z } from "zod";
import { accountProviders, localAccountId, providerName } from "./account-identity.js";

/** Public account metadata only. CLI credentials never enter project config or SQLite. */
export const accountProvider = z.enum(accountProviders);
export type AccountProvider = z.infer<typeof accountProvider>;
export const localId = z.string().regex(localAccountId);
const label = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const identity = z.union([accountProvider, localId]);
export const accountPreferences = z
  .partialRecord(
    accountProvider,
    z.strictObject({
      automatic: z.boolean(),
      order: z
        .array(z.strictObject({ id: identity, label }))
        .min(1)
        .max(12),
    }),
  )
  .superRefine((prefs, ctx) => {
    for (const [provider, { order }] of Object.entries(prefs)) {
      const ids = new Set(order.map((row) => row.id));
      if (
        ids.size !== order.length ||
        !ids.has(provider) ||
        order.some((row) => row.id !== provider && !row.id.startsWith(provider + "-"))
      )
        ctx.addIssue({ code: "custom", message: t("账号标识与所属工具不匹配") });
      if (new Set(order.map((row) => row.label.toLowerCase())).size !== order.length)
        ctx.addIssue({ code: "custom", message: t("请使用不同的账号名称") });
    }
  });
export type AccountPreferences = z.infer<typeof accountPreferences>;
export const accountAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("add"), provider: accountProvider, label }),
  z.strictObject({ action: z.literal("login"), provider: accountProvider, id: identity }),
  z.strictObject({ action: z.literal("prefer"), provider: accountProvider, id: identity }),
  z.strictObject({ action: z.literal("rename"), provider: accountProvider, id: identity, label }),
  z.strictObject({ action: z.literal("remove"), provider: accountProvider, id: localId }),
  z.strictObject({
    action: z.literal("automatic"),
    provider: accountProvider,
    enabled: z.boolean(),
  }),
]);
export type AccountAction = z.infer<typeof accountAction>;

export function systemAccount(
  provider: AccountProvider,
): NonNullable<AccountPreferences[AccountProvider]> {
  return { automatic: true, order: [{ id: provider, label: t("默认账号") }] };
}

export function changeAccounts(prefs: AccountPreferences, change: AccountAction, addedId?: string) {
  const { provider } = change;
  const pool = structuredClone(prefs[provider] ?? systemAccount(provider));
  if (change.action === "add") {
    if (pool.order.length >= 12) throw new Error(t("每个工具最多管理 12 个账号。"));
    pool.order.unshift({ id: localId.parse(addedId), label: change.label });
  } else if (change.action === "automatic") {
    pool.automatic = change.enabled;
  } else {
    const row = pool.order.find((item) => item.id === change.id);
    if (!row) throw new Error(t("账号已变更，请刷新后重试。"));
    if (change.action === "rename") row.label = change.label;
    if (change.action === "prefer" || change.action === "remove") {
      pool.order.splice(pool.order.indexOf(row), 1);
      if (change.action === "prefer") pool.order.unshift(row);
    }
  }
  return accountPreferences.parse({ ...prefs, [provider]: pool });
}

type Snapshot = {
  localAccounts?: AccountPreferences | undefined;
  accountPools?: Record<string, readonly { id: string }[]> | undefined;
};

export const accountId = (provider: string, profile: string) => provider + "-" + profile;

/** Project homes are cruise-only. Keep paths and credentials out of metadata. */
export function projectAccounts(config: Snapshot) {
  return Object.entries(config.accountPools ?? {}).flatMap(([provider, profiles]) =>
    profiles.map(({ id }) => ({ provider, id: accountId(provider, id), label: id })),
  );
}

export function cruiseAccountQueue(config: Snapshot, provider: string) {
  const extra = projectAccounts(config).filter((account) => account.provider === provider);
  return [...accountQueue(config, provider), ...extra.map((account) => account.id)];
}

export function historyProvider(config: Snapshot, id: string) {
  return (
    projectAccounts(config).find((account) => account.id === id)?.provider ?? providerOf(config, id)
  );
}

export function accountQueue(config: Snapshot, provider: string): string[] {
  if (!config.localAccounts || !Object.hasOwn(config.localAccounts, provider)) return [provider];
  const pool = config.localAccounts[provider as AccountProvider];
  if (!pool) return [provider];
  return pool.order.slice(0, pool.automatic ? undefined : 1).map((row) => row.id);
}

export function providerOf(config: Snapshot, id: string): string {
  for (const [provider, pool] of Object.entries(config.localAccounts ?? {}))
    if (pool.order.some((item) => item.id === id)) return provider;
  return id;
}

export function accountLabel(config: Snapshot, id: string, display = (name: string) => name) {
  const provider = providerOf(config, id) as AccountProvider;
  if (!config.localAccounts || !Object.hasOwn(config.localAccounts, provider)) return;
  const row = config.localAccounts[provider]?.order.find((item) => item.id === id);
  return row && providerName(provider) + " · " + display(row.label);
}
