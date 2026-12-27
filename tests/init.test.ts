import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { parseConfig, readConfig } from "../src/config.js";
import { initPlan } from "../src/discovery.js";
import { registered, type Unregistered } from "./helpers/agents.js";

const base = realpathSync(tmpdir());
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

/** A project directory, optionally already holding a ekiden.json. */
function project(config?: unknown) {
  const root = mkdtempSync(join(base, "ekiden-init-"));
  dirs.push(root);
  if (config !== undefined) {
    const text = typeof config === "string" ? config : (JSON.stringify(config) ?? "");
    writeFileSync(join(root, "ekiden.json"), text);
  }
  return root;
}

/** Signed-in fakes only, each recording that init probed it. */
function fakes(
  probed: string[],
  ids: readonly string[],
  ran: string[] = [],
): Record<string, Unregistered> {
  const idle = (id: string): Unregistered => ({
    probe: async () => {
      probed.push(id);
      return {
        version: "fixture",
        authenticated: true,
        models: [],
        quota: { status: "ok", windows: [] },
      };
    },
    run: async () => {
      ran.push(id);
      return "";
    },
  });
  return Object.fromEntries(ids.map((id) => [id, idle(id)]));
}

const agents = {
  "my-acp": {
    command: ["my-acp-server", "acp"],
    label: "Mine",
    env: { MY_TOKEN: "fixture" },
    permission: "allow",
  },
};
const defaults = {
  roles: { plan: "codex", implement: "codex", review: "codex" },
  coordinator: "codex",
  fallback: ["codex"],
};

/** Exercise the same probe, proposal and JSON round-trip as init --force. */
async function regenerate(root: string, native = ["codex"]) {
  const probed: string[] = [];
  const ran: string[] = [];
  let declarations;
  const plan = await initPlan(
    (declared) => {
      declarations = declared.agents;
      return registered(fakes(probed, [...native, ...Object.keys(declared.agents ?? {})], ran));
    },
    root,
    AbortSignal.timeout(5000),
  );
  expect(probed.toSorted()).toEqual(plan.usable.toSorted());
  expect(ran).toEqual([]);
  expect(plan.suggested).toBeDefined();
  const written = JSON.parse(JSON.stringify(plan.suggested));
  writeFileSync(join(root, "ekiden.json"), JSON.stringify(written));
  expect(readConfig(root)).toEqual(parseConfig(plan.suggested));
  return { ...plan, written, probed, declarations };
}

describe("init", () => {
  it("uses authenticated agents without writing unrelated defaults", async () => {
    const { written, errors, declarations, usable } = await regenerate(project(), [
      "codex",
      "opencode",
    ]);
    expect(errors).toEqual([]);
    expect(declarations).toEqual({});
    expect(usable).toEqual(["codex", "opencode"]);
    expect(written).toEqual({
      roles: { plan: "codex", implement: "opencode", review: "codex" },
      coordinator: "codex",
      fallback: ["codex", "opencode"],
    });
  });

  it("regenerates only the role arrangement and keeps explicit project policy, including ACP settings", async () => {
    const root = project();
    const marker = join(root, "command-should-not-run");
    const commands = [
      ["pnpm", "check"],
      ["pnpm", "exec", "vitest", "run", "tests/init.test.ts", "--reporter", "verbose"],
      ["node", "-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
      ["tool", "arg with  two spaces", " leading and trailing "],
    ];
    const settings = {
      agents,
      models: { "my-acp": "project-model" },
      efforts: { "my-acp": "thorough" },
      delegates: ["my-acp"],
      routes: { debugging: "my-acp" },
      allowUnknownQuota: false,
      accountPools: { codex: [{ id: "extra", home: join(root, "profile") }] },
      standbyReviewer: "my-acp",
      autopilotFocus: "只改调度器",
      autopilotFallbacks: { review: ["my-acp"] },
      testCommands: commands,
      autopilotEvidenceCommands: commands,
      autopilotWorktreeSetup: commands,
      timeoutSeconds: 45,
      autopilotRepairLimit: 3,
    };
    writeFileSync(
      join(root, "ekiden.json"),
      JSON.stringify({
        ...settings,
        roles: { plan: "zcode", implement: "zcode", review: "zcode" },
        coordinator: "zcode",
        fallback: ["zcode"],
      }),
    );
    const { written, errors, declarations, probed } = await regenerate(root);
    expect(errors).toEqual([]);
    expect(declarations).toEqual(agents);
    expect(probed.toSorted()).toEqual(["codex", "my-acp"]);
    expect(written).toStrictEqual({
      ...settings,
      roles: { plan: "codex", implement: "my-acp", review: "codex" },
      coordinator: "codex",
      fallback: ["codex", "my-acp"],
    });
    expect((await regenerate(root)).written).toStrictEqual(written);
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps valid boundaries, and empty lists without materialising missing defaults", async () => {
    for (const fields of [
      { timeoutSeconds: 1, autopilotRepairLimit: 1 },
      { timeoutSeconds: 86_400, autopilotRepairLimit: 5 },
      {
        testCommands: [],
        autopilotWorktreeSetup: [],
        autopilotEvidenceCommands: [],
        delegates: [],
      },
      { autopilotWorktreeSetup: [["pnpm"]] },
      {
        autopilotWorktreeSetup: [
          ["pnpm", "install"],
          ["pnpm", "build"],
        ],
      },
      { autopilotWorktreeSetup: [["tool", " ", "\t\n", "  spaced  ", "中文参数", "--flag=a b"]] },
      { allowUnknownQuota: true },
    ]) {
      expect((await regenerate(project(fields))).written).toStrictEqual({ ...defaults, ...fields });
    }
  });

  it("does not treat arrays or invalid effort types as an empty valid config", () => {
    for (const value of [[], ["invalid"], { efforts: false }, { efforts: "high" }]) {
      expect(() => parseConfig(value)).toThrow();
    }
  });

  it("does not let an old effort alias replace or repair the current settings", () => {
    const input = { codexEffort: "low", efforts: { codex: "high" } };
    expect(parseConfig(input).efforts).toEqual({ codex: "high" });
    expect(input).toEqual({ codexEffort: "low", efforts: { codex: "high" } });
    for (const efforts of [false, null, "low", [], { codex: 5 }]) {
      expect(() => parseConfig({ ...input, efforts })).toThrow();
    }
  });

  it("normalizes legacy effort aliases instead of dropping them", async () => {
    const { written } = await regenerate(project({ codexEffort: "high" }));
    expect(written).toStrictEqual({ ...defaults, efforts: { codex: "high" } });
  });

  const invalidCommands = [
    "pnpm check",
    42,
    true,
    null,
    {},
    [null],
    [[]],
    [[""]],
    [["pnpm", 1]],
    [["pnpm", "check"], []],
    [
      ["pnpm", "check"],
      ["ok", ""],
    ],
    [["pnpm", ""]],
  ];
  const valid = {
    agents,
    timeoutSeconds: 45,
    autopilotRepairLimit: 3,
    testCommands: [["pnpm", "check"]],
    autopilotWorktreeSetup: [["pnpm", "install"]],
    autopilotEvidenceCommands: [["pnpm", "test"]],
  };
  it.each([
    ["timeoutSeconds", [0, -1, 86_401, 900.5, "900", null, true, {}, []]],
    ["autopilotRepairLimit", ["3", 2.5, null, true, {}, [], 0, -1, 6, 100]],
    ["testCommands", invalidCommands],
    ["autopilotWorktreeSetup", invalidCommands],
    ["autopilotEvidenceCommands", invalidCommands],
  ] as const)(
    "discards invalid %s independently, preserving the other fields",
    async (key, values) => {
      for (const value of values) {
        const root = project({ ...valid, [key]: value });
        const { written, declarations } = await regenerate(root);
        const expected: Record<string, unknown> = { ...valid };
        if (key === "timeoutSeconds") expected[key] = 900;
        else delete expected[key];
        expect(declarations).toEqual(agents);
        expect(written).toStrictEqual({
          ...expected,
          roles: { plan: "codex", implement: "my-acp", review: "codex" },
          coordinator: "codex",
          fallback: ["codex", "my-acp"],
        });
        expect(readConfig(root)).toMatchObject(expected);
      }
    },
  );

  it("uses fresh defaults when missing or damaged and never probes invalid declarations", async () => {
    for (const input of [undefined, "{ not json", "[]", { agents: { broken: { command: [] } } }]) {
      const { declarations, probed, written } = await regenerate(project(input));
      expect(declarations).toEqual({});
      expect(probed).toEqual(["codex"]);
      expect(written).toStrictEqual(defaults);
    }
    const { declarations, written, errors } = await regenerate(
      project({
        agents,
        routes: { debugging: "missing-agent" },
        timeoutSeconds: 7,
      }),
    );
    expect(declarations).toEqual({});
    expect(written).toEqual({ ...defaults, timeoutSeconds: 7 });
    expect(errors).toHaveLength(1);
  });

  it("leaves the file untouched when no agent is authenticated", async () => {
    const root = project(valid);
    const path = join(root, "ekiden.json");
    const before = readFileSync(path, "utf8");
    const plan = await initPlan(
      () =>
        registered({
          codex: {
            probe: async () => ({
              version: "fixture",
              authenticated: false,
              models: [],
              quota: { status: "ok", windows: [] },
            }),
            run: async () => {
              throw new Error("unexpected invocation");
            },
          },
        }),
      root,
      AbortSignal.timeout(5000),
    );
    expect(plan.usable).toEqual([]);
    expect(plan.errors).toEqual(["codex: not authenticated"]);
    expect(plan.suggested).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});
