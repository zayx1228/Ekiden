import { cliText } from "./cli-language.js";
import { t } from "./i18n.js";
import { existsSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";

import type { Command } from "commander";
import { z } from "zod";

import { ACP_CATALOG } from "./agents/acp-catalog.js";
import { probeAgents } from "./adapters/status.js";
import type { AgentId } from "./adapters/types.js";
import { BRAND, CONFIG_FILE } from "./brand.js";
import { projectConfigPath, readConfig, readConfigFile } from "./config.js";
import {
  discoverAgents,
  initPlan,
  type DiscoveredAgent,
  type SuggestedConfig,
} from "./discovery.js";
import { getRuntimeInfo } from "./env.js";
import { arrangement } from "./routing.js";
import { clean } from "./run-logs.js";
import { createAdapters } from "./runtime.js";

/** Adapters follow the project's registered agents, config declarations
 * included. A config that fails validation still gets the built-in set. */
export function adaptersFor(cwd: string) {
  try {
    return createAdapters(readConfig(cwd));
  } catch {
    return createAdapters();
  }
}

interface ConfigCheckIssue {
  path: string;
  message: string;
}

interface ConfigCheckResult {
  ok: boolean;
  path: string;
  error?: string;
  issues?: ConfigCheckIssue[];
}

function checkConfigFile(path: string): ConfigCheckResult {
  try {
    readConfigFile(path);
    return { ok: true, path };
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issues = error.issues.map((issue) => ({
        path: issue.path.length ? issue.path.map(String).join(".") : "(root)",
        message: clean(issue.message),
      }));
      return { ok: false, path, error: cliText("Configuration validation failed"), issues };
    }
    const message =
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? cliText("Configuration file not found")
        : error instanceof SyntaxError
          ? cliText("Invalid JSON")
          : clean((error as Error).message);
    return { ok: false, path, error: message };
  }
}

function checkConfigOnly(cwd: string, configPath: string | undefined, json?: boolean): void {
  const target = configPath !== undefined ? resolve(configPath) : projectConfigPath(cwd);
  const result = checkConfigFile(target);
  if (json) console.log(JSON.stringify(result, null, 2));
  else if (result.ok) console.log(cliText("Configuration OK: ") + result.path);
  else {
    console.error(cliText("Configuration check failed: ") + result.path);
    if (result.issues?.length) {
      for (const issue of result.issues) console.error("  " + issue.path + ": " + issue.message);
    } else if (result.error) console.error("  " + result.error);
  }
  if (!result.ok) process.exitCode = 1;
}

function describeDiscovered(agent: DiscoveredAgent): string {
  if (!agent.installed) return agent.id + cliText(": not detected");
  const location = agent.command ?? agent.appPath ?? cliText("(unknown path)");
  // A desktop app is not a launchable CLI, so it is detected but not registered.
  return agent.kind === "desktop"
    ? agent.id +
        cliText(": desktop app · ") +
        location +
        cliText(" · CLI adapter requires a command")
    : agent.id + cliText(": cli · ") + location;
}

async function chooseRole(
  reader: Interface,
  label: string,
  available: AgentId[],
  fallback: AgentId,
): Promise<AgentId> {
  const answer = (
    await reader.question(label + " [" + available.join("/") + "] (" + fallback + "): ")
  )
    .trim()
    .toLowerCase();
  if (!answer) return fallback;
  if (!available.some((id) => id === answer)) {
    throw new Error(cliText("Invalid ") + label.toLowerCase() + ": " + answer);
  }
  return answer as AgentId;
}

async function wizard(suggested: SuggestedConfig, available: AgentId[]): Promise<SuggestedConfig> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      cliText(
        "--wizard requires an interactive terminal; run init without --wizard for detected defaults",
      ),
    );
  }
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const plan = await chooseRole(reader, cliText("Planner"), available, suggested.roles.plan);
    const implement = await chooseRole(
      reader,
      cliText("Implementer"),
      available,
      suggested.roles.implement,
    );
    const review = await chooseRole(reader, cliText("Reviewer"), available, suggested.roles.review);
    return { ...suggested, ...arrangement({ plan, implement, review }) };
  } finally {
    reader.close();
  }
}

export function registerSetup(
  program: Command,
  interruptible: <T>(action: (signal: AbortSignal) => Promise<T>) => Promise<T>,
) {
  program
    .command("doctor")
    .description(
      cliText(
        "Check runtime, Agent installations, accounts and subscription quota without inference",
      ),
    )
    .option("--cwd <path>", cliText("Project location"), process.cwd())
    .option(
      "--config <path>",
      cliText("Check an explicit configuration, including cruise accounts"),
    )
    .option("--config-only", cliText("Check project configuration offline without starting agents"))
    .option("--runtime-only", cliText("Check only Node.js and SQLite"))
    .option("--json", cliText("Print a JSON report"))
    .action(
      async (opts: {
        cwd: string;
        config?: string;
        configOnly?: boolean;
        runtimeOnly?: boolean;
        json?: boolean;
      }) => {
        if (opts.configOnly && opts.runtimeOnly)
          throw new Error(cliText("--config-only cannot be combined with --runtime-only"));
        const cwd = resolve(opts.cwd);
        if (opts.configOnly) {
          checkConfigOnly(cwd, opts.config, opts.json);
          return;
        }
        const runtime = getRuntimeInfo();
        const adapters =
          opts.config && !opts.runtimeOnly
            ? createAdapters(readConfig(cwd, opts.config), { cruise: true })
            : adaptersFor(cwd);
        const discovered = opts.runtimeOnly ? [] : discoverAgents({ cwd });
        const agents = opts.runtimeOnly
          ? {}
          : await interruptible((signal) => probeAgents(adapters, cwd, signal));
        const catalog = ACP_CATALOG.map((entry) => ({
          id: entry.id,
          label: entry.label,
          command: entry.command,
          ...(entry.runner && { runner: true }),
          registered: !!adapters[entry.id],
        }));
        if (opts.json)
          console.log(JSON.stringify({ runtime, discovered, agents, catalog }, null, 2));
        else {
          console.log(cliText("Runtime"));
          console.log("  Node.js: " + runtime.nodeVersion + (runtime.isLts ? " (LTS)" : ""));
          console.log(
            "  SQLite: " +
              (runtime.sqliteAvailable ? cliText("available") : cliText("unavailable")),
          );
          if (!opts.runtimeOnly) {
            console.log(cliText("\nAgents discovered"));
            for (const agent of discovered) console.log("  " + describeDiscovered(agent));
            console.log(cliText("\nSupported agents"));
            for (const [id, probe] of Object.entries(agents)) {
              if (!probe) continue;
              if ("error" in probe) {
                console.log("  " + id + ": " + probe.error);
                continue;
              }
              const status = probe;
              console.log(
                "  " +
                  id +
                  ": " +
                  status.version +
                  " · " +
                  (status.authenticated ? cliText("authenticated") : cliText("not authenticated")) +
                  cliText(" · quota ") +
                  status.quota.status,
              );
              for (const window of status.quota.windows) {
                console.log(
                  "    " +
                    window.name +
                    " " +
                    window.usedPercent +
                    cliText("% used") +
                    (window.resetsAt ? cliText(" · resets ") + window.resetsAt : ""),
                );
              }
              if (status.catalogError) console.log(cliText("    Models: ") + status.catalogError);
              const models = status.catalog?.map(({ id }) => id) ?? status.models;
              if (models.length) console.log(cliText("    Models: ") + models.join(", "));
            }
            console.log(cliText("\nACP catalog"));
            for (const entry of catalog) {
              const state = entry.registered
                ? t("已接入（见上）")
                : entry.runner
                  ? t("{0} 按需下载，可在 {1} agents 中启用", entry.command[0], CONFIG_FILE)
                  : t("未检测到；安装后自动接入，或用 {0} agents 指定命令", CONFIG_FILE);
              console.log("  " + entry.id + " · " + entry.label + ": " + state);
              console.log("    " + entry.command.join(" "));
            }
          }
        }
        if (!runtime.sqliteAvailable) process.exitCode = 1;
      },
    );

  program
    .command("init")
    .description(cliText("Create {0} using detected Agent installations", CONFIG_FILE))
    .option("--cwd <path>", cliText("Project location"), process.cwd())
    .option("--force", cliText("Overwrite an existing {0}", CONFIG_FILE))
    .option("--wizard", cliText("Confirm Agent roles interactively (requires a TTY)"))
    .action(async (opts: { cwd: string; force?: boolean; wizard?: boolean }) => {
      const cwd = resolve(opts.cwd);
      const target = projectConfigPath(cwd);
      if (!opts.force && existsSync(target)) {
        throw new Error(target + cliText(" already exists; re-run with --force to overwrite"));
      }
      const { usable, errors, suggested } = await interruptible((signal) =>
        initPlan(createAdapters, cwd, signal),
      );
      if (errors.length) console.log(cliText("Skipped: ") + errors.join("; "));
      if (!suggested) {
        throw new Error(
          cliText(
            "No runnable Agent found. Install and sign in to an agent CLI ({0} doctor lists what it detects), or declare any ACP agent under `agents` in {1}.",
            BRAND.id,
            CONFIG_FILE,
          ),
        );
      }
      console.log(cliText("Validated: ") + usable.join(", "));
      const config = opts.wizard ? await wizard(suggested, usable) : suggested;
      writeFileSync(target, JSON.stringify(config, null, 2) + "\n", {
        flag: opts.force ? "w" : "wx",
      });
      console.log(cliText("Created ") + target);
      console.log(
        cliText("Roles: plan=") +
          config.roles.plan +
          cliText(" implement=") +
          config.roles.implement +
          cliText(" review=") +
          config.roles.review,
      );
      console.log(cliText("Next: ") + BRAND.id + " doctor --cwd " + cwd);
    });
}
