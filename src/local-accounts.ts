import { t } from "./i18n.js";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

import {
  accountProvider,
  projectAccounts,
  localId,
  systemAccount,
  type AccountPreferences,
  type AccountProvider,
} from "./accounts.js";
import { AcpAdapter } from "./adapters/acp.js";
import { CodexAdapter, defaultCodexHome } from "./adapters/codex.js";
import { OpenCodeAdapter } from "./adapters/opencode.js";
import {
  AgentFailure,
  quotaUnavailable,
  type Adapters,
  type AgentAdapter,
} from "./adapters/types.js";
import { matchingSpec } from "./agents/registry.js";
import type { AppConfig } from "./config.js";
import { executable, findExecutable, runCommand } from "./process.js";
import type { Store } from "./store.js";
import { workspaceKey } from "./workspace.js";

/** Login is offered only for native tools and the exact catalog Claude integration.
 * In particular an arbitrary project command called "codex" cannot inherit a home. */
export function supportsAccounts(provider: AccountProvider, base: Adapters, config: AppConfig) {
  if (provider === "codex") return base.codex instanceof CodexAdapter;
  if (provider === "opencode") return base.opencode instanceof OpenCodeAdapter;
  return (
    base.claude instanceof AcpAdapter &&
    !!matchingSpec(provider, base.claude.spec) &&
    !Object.keys(config.agents.claude?.env ?? {}).length &&
    !!findExecutable("claude", process.cwd())
  );
}

export function accountHome(directory: string, id: string, create: boolean) {
  const root = join(resolve(directory), "accounts");
  const home = join(root, localId.parse(id));
  for (const path of [root, home]) {
    if (create) mkdirSync(path, { recursive: path === root, mode: 0o700 });
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error(t("账号目录无效，请检查本机账号设置。"));
  }
  // Use the same physical path as fs.promises.realpath in discovery, even
  // when Windows supplies a short (8.3) profile name or macOS aliases /var.
  return realpathSync.native(home);
}

function claudeEnvironment(home?: string) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_(OAUTH_TOKEN|OAUTH_TOKEN_FILE_DESCRIPTOR|USE_.*)|CLAUDE_CONFIG_DIR)$/i.test(
        key,
      )
    )
      delete env[key];
  }
  const dir = home ?? process.env.CLAUDE_CONFIG_DIR;
  if (dir) env.CLAUDE_CONFIG_DIR = dir;
  return env;
}

function canonical(dir: string) {
  return workspaceKey(existsSync(dir) ? realpathSync.native(dir) : resolve(dir));
}

function claudeAccount(
  config: AppConfig,
  base: AgentAdapter,
  id: string,
  label: string,
  home?: string,
): AgentAdapter {
  const env = claudeEnvironment(home);
  const spec = {
    ...base.spec,
    label,
    ...(home && { settingsFrom: "claude" }),
    billing: { ...base.spec.billing, pool: id },
  };
  const acp = new AcpAdapter(
    { command: base.spec.command!, permission: config.agents.claude?.permission, spec },
    env,
  );
  const probe = async (cwd: string, signal = AbortSignal.timeout(15_000)) => {
    const result = await runCommand(
      ["claude", "auth", "status"],
      cwd,
      AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      undefined,
      undefined,
      env,
    );
    if (result.code === 1) throw new AgentFailure("auth", t("请先登录 Claude Code。"), true, true);
    const status = z
      .object({
        loggedIn: z.boolean(),
        authMethod: z.string(),
        configDirectory: z.string().optional(),
      })
      .parse(JSON.parse(result.stdout.toString()));
    if (result.code !== 0 || !status.loggedIn || status.authMethod !== "claude.ai")
      throw new AgentFailure("auth", t("请使用 Claude 订阅登录。"), true, true);
    if (home && status.configDirectory && canonical(home) !== canonical(status.configDirectory))
      throw new AgentFailure("configuration", t("Claude Code 使用了不同的登录目录。"), true, true);
    return {
      authenticated: true,
      version: "Claude Code",
      models: [],
      quota: quotaUnavailable(t("已登录。Claude 未提供额度读数，收到明确限额时接力。")),
    };
  };
  return {
    spec,
    probe,
    loginCommand: (cwd) => ({ file: executable("claude", cwd), args: ["auth", "login"], env }),
    async run(request, emit, signal) {
      // A pinned chat can skip quota preflight. Never let it silently use API billing.
      if (!request.checkQuota) await probe(request.cwd, signal);
      return acp.run(request, emit, signal);
    },
  };
}

export function accountAdapter(
  directory: string,
  base: Adapters,
  config: AppConfig,
  provider: AccountProvider,
  id: string,
  name: string,
  create = false,
): AgentAdapter {
  if (
    !supportsAccounts(provider, base, config) ||
    (id !== provider && !id.startsWith(provider + "-"))
  )
    throw new Error(t("当前工具不支持独立登录。"));
  const home = id === provider ? undefined : accountHome(directory, id, create);
  return forAccount(base, config, provider, id, name, home);
}

// The login and restore paths must pass the exact directory they validated.
function forAccount(
  base: Adapters,
  config: AppConfig,
  provider: AccountProvider,
  id: string,
  name: string,
  home: string | undefined,
): AgentAdapter {
  if (provider === "claude")
    return claudeAccount(config, base.claude!, id, "Claude · " + name, home);
  if (provider === "opencode") {
    const opencode = base.opencode as OpenCodeAdapter;
    return home ? opencode.forAccount(id, home, name) : opencode;
  }
  const codex = base.codex as CodexAdapter;
  return home ? codex.forAccount(id, home, "Codex · " + name) : codex;
}

/** Preserve the launch snapshot across supervised worker restarts. Do not
 * substitute another account when a saved identity was explicitly removed. */
export function restoreAccounts(store: Store, base: Adapters, config: AppConfig): Adapters {
  if (!config.localAccounts) return base;
  const saved = store.accounts();
  const reserved = new Set(projectAccounts(config).map(({ id }) => id));
  const all = { ...base };
  for (const provider of accountProvider.options) {
    const pool = config.localAccounts[provider];
    if (!pool) continue;
    if (!supportsAccounts(provider, base, config)) throw new Error(t("当前工具不支持独立登录。"));
    const homes = new Set<string>();
    const register = (key: string) => {
      if (homes.has(key)) throw new Error(t("账号不能共用同一登录目录。"));
      homes.add(key);
    };
    if (provider === "codex") register(canonical(defaultCodexHome()));
    else if (provider === "claude" && process.env.CLAUDE_CONFIG_DIR)
      register(canonical(process.env.CLAUDE_CONFIG_DIR));
    else if (provider === "opencode" && process.env.OPENCODE_DB)
      register(canonical(process.env.OPENCODE_DB));
    for (const { id, label } of pool.order) {
      let home: string | undefined;
      if (id !== provider) {
        if (base[id] || reserved.has(id)) throw new Error(t("本机账号与项目中的 Agent 标识冲突。"));
        if (!saved[provider]?.order.some((item) => item.id === id))
          throw new Error(t("任务使用的账号已移除，请重新启动任务。"));
        try {
          home = accountHome(store.directory, id, false);
          register(
            provider === "opencode" ? canonical(join(home, "opencode.db")) : workspaceKey(home),
          );
        } catch {
          // Keep the settings panel usable even after someone moved a login
          // directory. Never silently recreate it or use the default CLI login.
          const fail = async (): Promise<never> => {
            throw new AgentFailure(
              "configuration",
              t("账号目录丢失或重复，请移除此账号后重新添加。"),
              true,
              true,
            );
          };
          all[id] = {
            spec: { ...base[provider]!.spec, label, settingsFrom: provider, billing: { pool: id } },
            probe: fail,
            run: fail,
          };
          continue;
        }
      }
      all[id] = forAccount(base, config, provider, id, label, home);
    }
  }
  if (config.accountPools?.codex.length) CodexAdapter.assertDistinctHomes(all);
  return all;
}

export function accountProject(
  store: Store,
  project: { config: AppConfig; adapters: Adapters },
  panel = false,
) {
  const saved = store.accounts();
  const localAccounts: AccountPreferences = {};
  for (const provider of accountProvider.options) {
    if (!supportsAccounts(provider, project.adapters, project.config)) continue;
    const pool = saved[provider];
    if (panel || pool) localAccounts[provider] = pool ?? systemAccount(provider);
  }
  if (!Object.keys(localAccounts).length) return project;
  const config = { ...project.config, localAccounts };
  return { config, adapters: restoreAccounts(store, project.adapters, config) };
}
