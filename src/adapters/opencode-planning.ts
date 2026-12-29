import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { parse, type ParseError } from "jsonc-parser";
import { z } from "zod";

import { localText } from "../skill-files.js";
import type { OpenCodeServer } from "./opencode-server.js";
import { planningResources } from "./planning-files.js";
import { unconfirmedPlanning } from "./types.js";

const policies = ["plugin.use", "mcp.use", "skill.use"].map((action) => ({
  action,
  resource: "*",
  effect: "deny",
}));

const rules = z
  .array(
    z.looseObject({
      action: z.string(),
      effect: z.enum(["allow", "deny"]),
      resource: z.string(),
    }),
  )
  .optional();

function checkedConfig(text: string) {
  const errors: ParseError[] = [];
  const config = z
    .looseObject({
      policies: rules,
      experimental: z.looseObject({ policies: rules }).optional(),
    })
    .safeParse(parse(text, errors, { allowTrailingComma: true }));
  if (errors.length || !config.success) throw unconfirmedPlanning("OpenCode");
  for (const rule of [
    ...(config.data.policies ?? []),
    ...(config.data.experimental?.policies ?? []),
  ]) {
    if (
      rule.effect === "allow" &&
      (policies.some(({ action }) => action === rule.action) ||
        (rule.action === "integration.use" && /^(mcp|plugin|skill):/.test(rule.resource)))
    )
      throw unconfirmedPlanning("OpenCode");
  }
  return config.data;
}

/** OpenCode evaluates global policy above inline policy. A conflicting allow
 * can load a plugin before /api/plugin even lists it. Never change a user's config. */
async function checkOverrides(env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal) {
  const system =
    process.platform === "darwin"
      ? "/Library/Application Support/opencode"
      : process.platform === "win32"
        ? join(env.ProgramData || "C:\\ProgramData", "opencode")
        : "/etc/opencode";
  const dirs = [
    system,
    resolve(cwd, env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "opencode"),
  ];
  if (env.OPENCODE_CONFIG_DIR) dirs.push(resolve(cwd, env.OPENCODE_CONFIG_DIR));
  const files = dirs.flatMap((dir) =>
    ["opencode.json", "opencode.jsonc"].map((name) => join(dir, name)),
  );
  if (env.OPENCODE_CONFIG) files.push(resolve(cwd, env.OPENCODE_CONFIG));
  if (env.OPENCODE_CLI_CONFIG_CONTENT) checkedConfig(env.OPENCODE_CLI_CONFIG_CONTENT);
  for (const file of files) {
    try {
      checkedConfig((await localText(file, dirname(file), 1024 * 1024, signal)).text);
    } catch (error) {
      signal.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw unconfirmedPlanning("OpenCode");
    }
  }
}

// V2 before 2.2.3 silently ignores plugin.use and mcp.use. Check before a
// location starts up, since a plugin can run code even before a prompt.
export function confirmPlanningVersion(version: string) {
  const supported = /^opencode v2\.(\d+)\.(\d+)$/i.exec(version);
  if (
    !supported ||
    Number(supported[1]) < 2 ||
    (Number(supported[1]) === 2 && Number(supported[2]) < 3)
  )
    throw unconfirmedPlanning("OpenCode");
}

export async function planningEnvironment(
  cwd: string,
  signal: AbortSignal,
  source: NodeJS.ProcessEnv,
) {
  const env = { ...source };
  await checkOverrides(env, cwd, signal);
  const contentKey = Object.keys(env).find(
    (key) => key.toUpperCase() === "OPENCODE_CONFIG_CONTENT",
  );
  const config = checkedConfig((contentKey && env[contentKey]) || "{}");
  // A Windows child may see a case variant before an override.
  for (const key of Object.keys(env))
    if (
      /^OPENCODE_(?:CONFIG_CONTENT|CONFIG_PROJECT_DISABLE|DISABLE_PROJECT_CONFIG|DISABLE_CLAUDE_CODE)$/i.test(
        key,
      )
    )
      delete env[key];
  return {
    ...env,
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...config,
      policies: [...(config.policies ?? []), ...policies],
    }),
  };
}

export async function confirmPlanningHost(server: OpenCodeServer, signal: AbortSignal) {
  // V2 initially returns an empty plugin list while the location is loading.
  // Wait for the native catalog, then reject every external entry.
  const builtin = z.object({
    data: z.array(z.object({ source: z.object({ type: z.literal("builtin") }) })),
  });
  const deadline = Date.now() + 5000;
  while (true) {
    const plugins = builtin.safeParse(await server.call("/api/plugin", "GET", signal));
    if (!plugins.success) throw unconfirmedPlanning("OpenCode");
    if (plugins.data.data.length) break;
    if (Date.now() > deadline) throw unconfirmedPlanning("OpenCode");
    await delay(100, undefined, { signal });
  }
  if (
    !z.object({ data: z.tuple([]) }).safeParse(await server.call("/api/mcp", "GET", signal)).success
  )
    throw unconfirmedPlanning("OpenCode");
}

export async function planningPermissions(
  server: OpenCodeServer,
  cwd: string,
  signal: AbortSignal,
) {
  await confirmPlanningHost(server, signal);
  // Glob and grep authorize their input pattern, not the paths they inspect.
  // Directory reads list names. Only the exact inspected entries are readable.
  const { resources, truncated } = await planningResources(cwd, signal).catch(() => {
    signal.throwIfAborted();
    throw unconfirmedPlanning("OpenCode");
  });
  return {
    truncated,
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      ...resources.map((resource) => ({ action: "read", resource, effect: "allow" })),
    ],
  };
}

export function confirmPlanningSession(result: unknown, id: string, permissions: unknown) {
  const session = z
    .object({ data: z.object({ id: z.literal(id), permissions: z.array(z.unknown()) }) })
    .safeParse(result);
  if (!session.success || !isDeepStrictEqual(session.data.data.permissions, permissions))
    throw unconfirmedPlanning("OpenCode");
}
