import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { registered, type Unregistered } from "./helpers/agents.js";
import { discoverSkills } from "../src/skill-discovery.js";
import { readSkill } from "../src/skill-files.js";
import { resolveSkills, type SkillTarget } from "../src/skills.js";
import { agentTurn } from "../src/agent.js";
import { createNativeTurn } from "./helpers/native-turn.js";
import { configSchema } from "../src/config.js";
import { runAutopilot } from "../src/autopilot.js";
import { cruiseRepository } from "./helpers/cruise-repository.js";
import { DesktopSkills } from "../src/desktop/skill-service.js";
import { toolSuggestion } from "../src/desktop/tool-service.js";
import { DesktopController } from "../src/desktop/controller.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { createGitProject } from "../src/desktop/project.js";

const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { force: true, recursive: true });
});
function fixture() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-skills-"));
  fixtures.push(root);
  const home = join(root, "home");
  const cwd = join(root, "项目");
  const directory = join(root, "state");
  for (const dir of [home, cwd, directory]) mkdirSync(dir);
  const put = (name: string, text: string) => {
    mkdirSync(dirname(name), { recursive: true });
    writeFileSync(name, text);
    return name;
  };
  const project = workspaceKey(cwd);
  const target = { project, chat: "draft:sample" };
  const scan = (env: NodeJS.ProcessEnv = {}) =>
    discoverSkills(
      {
        home,
        env,
        directory,
        projects: [{ root: project, cwd }],
        accounts: {
          codex: {
            automatic: true,
            order: [{ id: "codex-local-0123456789abcdef", label: "Other" }],
          },
        },
      },
      AbortSignal.timeout(8000),
    );
  return { root, cwd, home, directory, put, scan, target };
}
const skill = (name: string, text = "use the cobalt marker") =>
  "---\nname: " + name + "\ndescription: >-\n  Make release\n  notes\n---\n" + text;

it("discovers global, project, shared, plugin and isolated account skills and exposes only MCP metadata", async () => {
  const { cwd, home, put, scan, directory } = fixture();
  put(join(home, ".codex/skills/one/SKILL.md"), skill("one"));
  put(join(home, ".codex/plugins/cache/vendor/package/v1/skills/extra/SKILL.md"), skill("extra"));
  put(join(home, ".config/opencode/skills/b/SKILL.md"), skill("b"));
  put(join(cwd, ".agents/skills/shared/SKILL.md"), skill("shared"));
  put(join(cwd, ".claude/skills/story/SKILL.md"), skill("story"));
  put(join(directory, "accounts/codex-local-0123456789abcdef/skills/alt/SKILL.md"), skill("alt"));
  put(
    join(home, ".codex/config.toml"),
    '[mcp_servers."tools.dev"]\ncommand="SECRET"\nenabled=false\n[mcp_servers."tools.dev".env]\nTOKEN="SECRET"\n',
  );
  put(
    join(home, ".config/opencode/opencode.jsonc"),
    '{// comment\n "mcp":{"legacy":{"type":"remote","url":"SECRET",},},}',
  );
  put(
    join(cwd, ".opencode/opencode.json"),
    '{"mcp":{"servers":{"docs":{"disabled":true,"headers":{"auth":"SECRET"}}}}}',
  );
  put(join(cwd, ".mcp.json"), '{"mcpServers":{"tickets":{"command":"SECRET"}}}');
  put(
    join(home, ".claude.json"),
    JSON.stringify({
      projects: {
        [cwd]: { mcpServers: { docs2: { url: "SECRET" } } },
        "/unknown": { mcpServers: { "out-of-scope": {} } },
      },
    }),
  );
  const { documents, mcp, warnings } = await scan();
  expect(warnings).toEqual([]);
  const entries = [...documents.values()].map((d) => d.info);
  expect(entries.map((e) => e.name).sort()).toEqual([
    "alt",
    "b",
    "extra",
    "one",
    "shared",
    "story",
  ]);
  expect(entries.find((e) => e.name === "shared")?.sources.map((s) => s.agent)).toContain("codex");
  expect(entries.find((e) => e.name === "story")?.sources.map((s) => s.agent)).toEqual([
    "claude",
    "opencode",
    "github-copilot-cli",
  ]);
  expect(entries.find((e) => e.name === "extra")?.sources[0]?.plugin).toBe("package@v1");
  expect(entries.find((e) => e.name === "alt")?.sources[0]?.account).toBe("Other");
  expect(entries[0]?.description).toBe("Make release notes");
  expect(
    mcp
      .filter((row) => row.name === "tickets")
      .map((row) => row.agent)
      .sort(),
  ).toEqual(["claude", "github-copilot-cli"]);
  expect(mcp.map((m) => m.name).sort()).toEqual([
    "docs",
    "docs2",
    "legacy",
    "tickets",
    "tickets",
    "tools.dev",
  ]);
  expect(
    mcp
      .filter((m) => !m.enabled)
      .map((m) => m.name)
      .sort(),
  ).toEqual(["docs", "tools.dev"]);
  expect(JSON.stringify({ mcp, warnings, entries })).not.toMatch(/SECRET|cobalt|headers|command/);
});

it("reads an overlapping OpenCode config once without hiding distinct files or shared services", async () => {
  const { home, cwd, put, scan } = fixture();
  const root = join(home, ".config/opencode");
  const content = '{"mcp":{"docs":{"url":"SECRET"}}}';
  const file = put(join(root, "opencode.json"), content);
  put(join(root, "opencode.jsonc"), content);
  put(join(cwd, ".mcp.json"), '{"mcpServers":{"docs":{"command":"SECRET"}}}');
  const alias = join(home, "same-config");
  symlinkSync(root, alias, "junction");
  const { mcp, warnings } = await scan({ OPENCODE_CONFIG_DIR: alias, OPENCODE_CONFIG: file });
  expect(warnings).toEqual([]);
  expect(mcp.map((entry) => entry.agent).sort()).toEqual([
    "claude",
    "github-copilot-cli",
    "opencode",
    "opencode",
  ]);
  expect(new Set(mcp.map((entry) => entry.file)).size).toBe(3);
  expect(JSON.stringify(mcp)).not.toContain("SECRET");
});

it("skips malformed, oversized or escaping sources without exposing their contents", async () => {
  const { home, cwd, root, scan, put, directory } = fixture();
  put(join(cwd, ".claude/skills/unsafe/SKILL.md"), "---\nname: [SECRET\n---\n");
  put(join(cwd, ".opencode/skills/huge/SKILL.md"), "x".repeat(131073));
  put(join(cwd, ".mcp.json"), '{"mcpServers":{"SECRET"');
  put(join(home, ".codex/skills/good/SKILL.md"), skill("good"));
  const outside = join(root, "private");
  put(join(outside, "SKILL.md"), skill("SECRET"));
  symlinkSync(
    outside,
    join(cwd, ".claude/skills/link"),
    process.platform === "win32" ? "junction" : "dir",
  );
  put(join(outside, "skills/private/SKILL.md"), skill("SECRET"));
  mkdirSync(join(directory, "accounts"));
  symlinkSync(
    outside,
    join(directory, "accounts/codex-local-0123456789abcdef"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const inventory = await scan();
  expect(inventory.documents.size).toBe(1);
  expect(inventory.warnings.length).toBeGreaterThanOrEqual(4);
  expect(JSON.stringify(inventory.warnings)).not.toContain("SECRET");
  await expect(
    discoverSkills(
      { projects: [], home, accounts: {}, directory: root, env: {} },
      AbortSignal.abort(),
    ),
  ).rejects.toThrow();
});

it("reports disabled Codex skills independently and respects ZCode and Copilot MCP precedence", async () => {
  const { home, cwd, scan, put } = fixture();
  put(join(home, ".codex/skills/a/SKILL.md"), skill("a"));
  put(join(home, ".codex/skills/b/SKILL.md"), skill("b"));
  put(join(home, ".codex/config.toml"), '[[skills.config]]\nname="b"\nenabled=false\n');
  put(join(home, ".agents/mcp.json"), '{"mcpServers":{"user":{"command":"SECRET"}}}');
  put(join(cwd, ".zcode/config.json"), '{"mcpServers":{"preferred":{"command":"SECRET"}}}');
  put(join(cwd, ".agents/mcp.json"), '{"mcpServers":{"ignored":{"command":"SECRET"}}}');
  put(join(cwd, ".github/mcp.json"), '{"tickets":{"command":"SECRET"}}');
  const { documents, mcp, warnings } = await scan();
  expect(warnings).toEqual([]);
  const states = [...documents.values()]
    .map(({ info }) => [info.name, !!info.sources[0]?.disabled])
    .sort();
  expect(states).toEqual([
    ["a", false],
    ["b", true],
  ]);
  expect(mcp.map((s) => [s.agent, s.name])).toEqual([
    ["zcode", "user"],
    ["zcode", "preferred"],
    ["github-copilot-cli", "tickets"],
  ]);
  expect(JSON.stringify(mcp)).not.toContain("SECRET");
});

it("keeps an approved snapshot until explicit update and isolates same-name versions and opt-outs", async () => {
  const { home, cwd, put, directory, target } = fixture();
  const path = put(join(home, "one/SKILL.md"), skill("draft"));
  const project = put(join(cwd, "two/SKILL.md"), skill("draft", "project"));
  const store = new Store(directory);
  try {
    const a = await readSkill(path, home, [{ agent: "codex" }], AbortSignal.timeout(5000));
    const b = await readSkill(project, cwd, [{ agent: "claude" }], AbortSignal.timeout(5000));
    const id = (d: typeof a) => ({ id: d.info.id, version: d.info.version });
    const bind = { action: "bind", scope: "global", agent: "", enabled: true } as const;
    store.skills.change(target, { ...id(a), ...bind }, a);
    expect(() => store.skills.change(target, { ...id(b), ...bind }, b)).toThrow();
    expect(store.skills.saved()).toHaveLength(1);
    store.skills.change(target, { ...id(b), ...bind, scope: "project" }, b);
    expect(store.skills.active(target, "opencode")).toEqual([id(b)]);
    const other: SkillTarget = { project: "elsewhere", chat: "chat" };
    expect(store.skills.active(other, "opencode")).toEqual([id(a)]);
    put(path, skill("draft", "changed"));
    expect(store.skills.attach("task", store.skills.active(other, "opencode"))).toContain("cobalt");
    const fresh = await readSkill(path, home, [{ agent: "codex" }], AbortSignal.timeout(5000));
    store.skills.change(target, { ...id(fresh), action: "update" }, fresh);
    expect(store.skills.attach("task", store.skills.active(other, "opencode"))).toContain(
      "changed",
    );
    expect(() => store.skills.change(target, { ...id(a), action: "archive" })).toThrow();
    store.skills.change(target, { ...id(b), action: "archive" });
    store.skills.change(target, { ...id(b), action: "restore" });
    expect(store.skills.active(target, "opencode")).toEqual([id(fresh)]);
    store.skills.change(target, { ...id(fresh), ...bind, scope: "chat", enabled: false });
    expect(store.skills.active(target, "opencode")).toEqual([]);
    expect(store.skills.active({ ...target, chat: "other" }, "opencode")).toEqual([id(fresh)]);
    store.skills.change(target, { ...id(fresh), action: "forget" });
    expect(store.skills.bindings(target)).toEqual([]);
    expect(readFileSync(path, "utf8")).toContain("changed");
  } finally {
    store.close();
  }
});

it("cleans up only empty draft placeholders after the last skill is archived", async () => {
  const { home, cwd, directory, target, put } = fixture();
  const store = new Store(directory);
  try {
    store.rememberProject(target.project, cwd);
    const add = async (name: string) => {
      const doc = await readSkill(
        put(join(home, name, "SKILL.md"), skill(name)),
        home,
        [],
        AbortSignal.timeout(5000),
      );
      const { id, version } = doc.info;
      for (const chat of [target.chat, "draft:edited"])
        store.skills.change(
          { ...target, chat },
          { id, version, action: "bind", scope: "chat", agent: "", enabled: true },
          doc,
        );
      return { id, version };
    };
    const a = await add("one");
    const b = await add("two");
    store.saveNewChatDraft(target.project, "draft:edited", "Keep these edits");
    store.skills.change(target, { ...a, action: "archive" });
    expect(store.newChatDraft(target.project, target.chat)).toBe("");
    store.skills.change(target, { ...b, action: "archive" });
    expect(store.newChatDraft(target.project, target.chat)).toBeUndefined();
    expect(store.newChatDraft(target.project, "draft:edited")).toBe("Keep these edits");
    expect(store.skills.bindings(target)).toEqual([]);
  } finally {
    store.close();
  }
});

it("compares Unicode skill names consistently and rejects updates that would auto-enable a manual skill", async () => {
  const { home, directory, target, put } = fixture();
  const store = new Store(directory);
  try {
    const bind = { action: "bind", scope: "project", agent: "codex", enabled: true } as const;
    const read = (folder: string, text: string) =>
      readSkill(put(join(home, folder, "SKILL.md"), text), home, [], AbortSignal.timeout(5000));
    const a = await read("a", skill("Éditions"));
    const b = await read("b", skill("e\u0301ditions"));
    store.skills.change(target, { ...bind, id: a.info.id, version: a.info.version }, a);
    expect(() =>
      store.skills.change(target, { ...bind, id: b.info.id, version: b.info.version }, b),
    ).toThrow();
    const manual = await read(
      "a",
      "---\nname: Éditions\ndisable-model-invocation: true\n---\nhand selected",
    );
    expect(() =>
      store.skills.change(
        target,
        { id: a.info.id, version: manual.info.version, action: "update" },
        manual,
      ),
    ).toThrow();
    expect(store.skills.document(a.info.id)?.content).toBe(a.content);
  } finally {
    store.close();
  }
});

it("uses the same registered targets for skill selection and binding, keeping stale bindings removable", async () => {
  const { cwd, directory, home, put, scan, target } = fixture();
  put(join(home, ".qwen/skills/notes/SKILL.md"), skill("notes"));
  const inventory = await scan();
  const { id, version, sources } = [...inventory.documents.values()][0]!.info;
  expect(sources).toEqual([{ agent: "qwen-code" }]);
  const discovery = vi
    .spyOn(await import("../src/skill-discovery.js"), "discoverSkills")
    .mockResolvedValue(inventory);
  const store = new Store(directory);
  const controller = new DesktopController(store, {}, { cwd, root: cwd });
  const service = new DesktopSkills(store);
  try {
    const view = controller.view();
    view.agents = [
      { id: "local-editor", label: "Local Editor", quotaTitle: "Local", models: "configured" },
    ];
    const bind = (agent: string, enabled: true | null = true) =>
      service.catalog(
        {
          target,
          change: { id, version, action: "bind", agent, scope: "project", enabled },
        },
        () => view,
        () => {},
      );
    const list = await bind("qwen-code");
    expect(list.agents).toEqual(
      expect.arrayContaining([
        { id: "qwen-code", label: "Qwen Code" },
        { id: "local-editor", label: "Local Editor" },
      ]),
    );
    await bind("local-editor");
    expect(service.summary({ target, agent: "local-editor" }, view)).toEqual(["notes"]);
    view.agents = [];
    await expect(bind("local-editor")).rejects.toThrow();
    await expect(bind("unregistered")).rejects.toThrow();
    const updated = await bind("local-editor", null);
    expect(updated.bindings.map((binding) => binding.agent)).toEqual(["qwen-code"]);
    expect(store.skills.active(target, "qwen-code")).toEqual([{ id, version, via: "qwen-code" }]);
  } finally {
    discovery.mockRestore();
    await controller.close();
  }
});

it("limits manual-only skills to chats and checks project, conversation, version and renderer input", async () => {
  const { home, cwd, directory, put, target } = fixture();
  const path = put(
    join(home, "manual/SKILL.md"),
    "---\nname: sample\ndisable-model-invocation: true\n---\ntest",
  );
  const store = new Store(directory);
  const controller = new DesktopController(store, {}, { cwd, root: cwd });
  const service = new DesktopSkills(store);
  try {
    await service.importFile(path);
    const entry = store.skills.saved()[0]!.info;
    const { id, version } = entry;
    expect(() => service.preview({ id, version, file: "unapproved" })).toThrow();
    expect(() => service.preview({ id, version: "0".repeat(64) })).toThrow();
    expect(service.preview({ id, version })).toContain("sample");
    const bind = { id, version, action: "bind", agent: "", enabled: true } as const;
    expect(() => store.skills.change(target, { ...bind, scope: "global" })).toThrow();
    store.skills.change(target, { ...bind, scope: "chat" });
    expect(service.summary({ target, agent: "codex" }, controller.view())).toEqual(["sample"]);
    const mounts = [{ id, version }];
    const member = { agent: "codex", model: "", fallbacks: [] };
    const profile = {
      name: "Release",
      members: { plan: member, implement: member, review: member },
      acceptance: "",
      madRun: true,
    };
    expect(store.skills.options()).toEqual([]);
    expect(() => store.writeTeam({ ...profile, mounts })).toThrow(/手动选择/);
    await expect(
      runAutopilot({
        cwd,
        adapters: {},
        store,
        config: configSchema.parse({}),
        mounts,
        duration: 60_000,
        maxRounds: 1,
        publish: () => {},
        signal: AbortSignal.timeout(2000),
      }),
    ).rejects.toThrow(/手动选择/);
    const saved = store.writeTeam({ ...profile, mounts: [] })!;
    const team = { id: saved.id, revision: saved.revision };
    const summary = (selection: object) =>
      service.summary({ target, agent: "codex", ...selection }, controller.view());
    expect(summary({ team })).toEqual([]);
    expect(summary({ handoff: [] })).toEqual([]);
    expect(summary({ handoff: mounts })).toEqual(["sample"]);
    expect(summary({ handoff: mounts, team })).toEqual(["sample"]);
    for (const wrong of [
      { ...target, project: "elsewhere" },
      { ...target, chat: "bbc2661c-d523-41ed-a8b3-d1e2981a7312" },
    ])
      expect(() => service.summary({ target: wrong, agent: "codex" }, controller.view())).toThrow();
  } finally {
    await controller.close();
  }
});

it("applies chat-only instructions to the selected chat and reviewed handoff but not saved tools or branches", async () => {
  const { home, cwd, directory, put, target } = fixture();
  const store = new Store(directory);
  const prompts: string[] = [];
  const fake: Unregistered = {
    probe: async () => ({
      authenticated: true,
      models: [],
      version: "mock",
      quota: { status: "ok", windows: [] },
    }),
    run: async ({ prompt }) => {
      prompts.push(prompt);
      return "done";
    },
  };
  const controller = new DesktopController(store, registered({ codex: fake, opencode: fake }), {
    cwd,
    root: cwd,
  });
  const wait = async (id: string) => {
    await vi.waitFor(() => expect(controller.detail(id).status).toBe("succeeded"));
    return id;
  };
  try {
    const path = put(
      join(home, "manual/SKILL.md"),
      "---\nname: sample\ndisable-model-invocation: true\n---\nselected-instructions",
    );
    const doc = await readSkill(path, home, [], AbortSignal.timeout(5000));
    const { id, version } = doc.info;
    store.skills.change(
      target,
      { id, version, action: "bind", scope: "chat", agent: "", enabled: true },
      doc,
    );
    const first = await wait(
      await controller.start({
        collaboration: "solo",
        task: "Write",
        primary: "codex",
        newDraft: target.chat,
      }),
    );
    expect(prompts.at(-1)).toContain("selected-instructions");
    const handoff = {
      from: first,
      recipient: "opencode",
      body: "",
      mounts: [{ id, version }],
      readOnly: false,
    };
    const next = await wait(
      await controller.start({ task: "Review", primary: "opencode", handoff, followUp: first }),
    );
    expect(prompts.at(-1)).toContain("selected-instructions");
    const tool = await toolSuggestion(store, store.describe(next), AbortSignal.timeout(2000));
    expect(tool.binding.mounts).toEqual([]);
    const fork = controller.forkChat({ root: target.project, chat: first, from: next }).id;
    const preview = controller.relayPreview({ from: fork, recipient: "codex" });
    expect(preview.skills).toMatchObject([{ id, selected: false }]);
    await wait(
      await controller.start({
        task: "Resume",
        collaboration: "solo",
        primary: "codex",
        followUp: fork,
      }),
    );
    expect(prompts.at(-1)).not.toContain("selected-instructions");
  } finally {
    await controller.close();
  }
});

it("flags stale team skills in the picker and allows repairing the same team", async () => {
  const { home, cwd, directory, put, target } = fixture();
  const store = new Store(directory);
  const controller = new DesktopController(store, {}, { cwd, root: cwd });
  const service = new DesktopSkills(store);
  try {
    const doc = await readSkill(
      put(join(home, "release/SKILL.md"), skill("release")),
      home,
      [],
      AbortSignal.timeout(5000),
    );
    const { id, version } = doc.info;
    store.skills.change(target, { id, version, action: "save" }, doc);
    const member = { agent: "codex", model: "", fallbacks: [] };
    const profile = {
      name: "Release",
      members: { plan: member, implement: member, review: member },
      acceptance: "",
      madRun: true,
    };
    const saved = store.writeTeam({ ...profile, mounts: [{ id, version }] })!;
    const team = { id: saved.id, revision: saved.revision };
    expect(service.summary({ target, agent: "codex", team }, controller.view())).toEqual([
      "release",
    ]);
    store.skills.change(target, { id, version, action: "archive" });
    expect(controller.listTeams()).toMatchObject([{ invalidMounts: true }]);
    expect(() => service.summary({ target, agent: "codex", team }, controller.view())).toThrow(
      /技能已变化/,
    );
    store.writeTeam({ ...profile, mounts: [] }, team);
    expect(controller.listTeams()[0]).toMatchObject({ id: team.id, revision: 2, skills: [] });
    expect(controller.listTeams()[0]?.invalidMounts).toBeUndefined();
  } finally {
    await controller.close();
  }
});

it("uses project skills on a replacement account and blocks mounts revoked during a quota probe", async () => {
  const { home, cwd, directory, put, target } = fixture();
  const store = new Store(directory);
  try {
    const doc = await readSkill(
      put(join(home, "SKILL.md"), skill("release")),
      home,
      [],
      AbortSignal.timeout(5000),
    );
    const { id, version } = doc.info;
    store.skills.change(
      target,
      { id, version, action: "bind", scope: "project", agent: "codex", enabled: true },
      doc,
    );
    const second = "codex-local-0123456789abcdef";
    const config = configSchema.parse({
      localAccounts: {
        codex: {
          automatic: true,
          order: [
            { id: "codex", label: "Main" },
            { id: second, label: "Backup" },
          ],
        },
      },
    });
    const ready = {
      authenticated: true,
      version: "fake",
      models: [],
      quota: { status: "ok", windows: [] },
    } as const;
    let revoke = false;
    const sent: string[] = [];
    const adapters = registered({
      codex: {
        probe: async () => ({ ...ready, models: [], quota: { status: "exhausted", windows: [] } }),
        run: vi.fn(),
      },
      [second]: {
        probe: async () => {
          if (revoke) store.skills.change(target, { id, version, action: "archive" });
          return { ...ready, models: [], quota: { status: "ok", windows: [] } };
        },
        run: async ({ prompt }) => {
          sent.push(prompt);
          return "done";
        },
      },
    });
    const start = () =>
      agentTurn(
        createNativeTurn(
          adapters,
          store,
          { cwd, root: cwd },
          "Write release notes",
          config,
          "codex",
        ),
        store,
        adapters,
        () => {},
        AbortSignal.timeout(8000),
      );
    expect((await start()).status).toBe("succeeded");
    expect(sent[0]).toContain("cobalt");
    revoke = true;
    const blocked = await start();
    expect(blocked.status).not.toBe("succeeded");
    expect(sent).toHaveLength(1);
    expect(store.skills.active(target, "codex")).toEqual([]);
  } finally {
    store.close();
  }
}, 20_000);

it("attaches the approved project and global skills to the right roles of an unattended cruise", async () => {
  const { root, cwd, write } = cruiseRepository("Write one note.");
  const store = new Store(join(root, "state"));
  try {
    const target = { project: workspaceKey(cwd), chat: "" };
    for (const [agent, marker] of [
      ["codex", "review-style"],
      ["opencode", "writing-style"],
      ["", "all-roles"],
    ] as const) {
      const path = join(root, marker, "SKILL.md");
      mkdirSync(dirname(path));
      writeFileSync(path, skill(marker, "instructions-" + marker));
      const doc = await readSkill(path, root, [], AbortSignal.timeout(5000));
      const { id, version } = doc.info;
      store.skills.change(
        target,
        { id, version, action: "bind", scope: agent ? "project" : "global", agent, enabled: true },
        doc,
      );
    }
    const prompts = new Map<string, string>();
    const fake: Unregistered = {
      probe: async () => ({
        authenticated: true,
        version: "mock",
        models: ["opencode-go/deepseek-v4.1-flash"],
        quota: { status: "ok", windows: [] },
      }),
      run: async ({ role, prompt }) => {
        prompts.set(role, prompt);
        if (role === "plan")
          return JSON.stringify({
            subtasks: [
              {
                id: "1",
                objective: "Write a note",
                dependencies: [],
                acceptanceCriteria: ["A note exists"],
              },
            ],
          });
        if (role === "review") return "PASS\nRead note.txt";
        write("note.txt", "done\n");
        return "Wrote note.txt";
      },
    };
    const result = await runAutopilot({
      cwd,
      store,
      adapters: registered({ codex: fake, zcode: fake, opencode: fake }),
      config: configSchema.parse({
        roles: { plan: "zcode", implement: "opencode", review: "codex" },
        models: { zcode: "glm-5.3", opencode: "opencode-go/deepseek-v4.1-flash" },
      }),
      duration: 60_000,
      maxRounds: 1,
      signal: AbortSignal.timeout(35_000),
      publish: () => {},
    });
    expect(result.commits).toBe(1);
    expect([...prompts.keys()]).toEqual(["plan", "implement", "review"]);
    for (const [role, prompt] of prompts) {
      expect(prompt).toContain("instructions-all-roles");
      expect(prompt.includes("instructions-review-style")).toBe(role === "review");
      expect(prompt.includes("instructions-writing-style")).toBe(role === "implement");
    }
  } finally {
    store.close();
  }
}, 40_000);

it("fences a selective handoff across providers, including a switch back to a native session", async () => {
  const { directory, cwd, target, put, home } = fixture();
  // A skill location can legitimately contain "private" (e.g. /private/var on
  // macOS). Exclude the actual request, answer, and constraints on every hop.
  const assertWithheld = (value: string | undefined, ...also: string[]) => {
    expect(value).not.toMatch(/private note|private answer|never publish/);
    for (const text of also) expect(value).not.toContain(text);
  };
  const calls: { role: string; prompt: string; session?: string | undefined; tools: number }[] = [];
  const fake: Unregistered = {
    probe: async () => ({
      authenticated: true,
      models: [],
      version: "mock",
      quota: { status: "ok", windows: [] },
    }),
    run: async ({ sessionId, role, prompt, tools }, emit) => {
      calls.push({ role, prompt, session: sessionId, tools: tools?.length ?? 0 });
      emit({ type: "session", id: "native-" + calls.length });
      return calls.length === 1 ? "private answer. 还有问题吗？" : "public reply";
    },
  };
  const store = new Store(directory);
  const controller = new DesktopController(store, registered({ codex: fake, opencode: fake }), {
    cwd,
    root: cwd,
  });
  const wait = async (id: string) => {
    await vi.waitFor(() => expect(controller.detail(id).status).toBe("succeeded"), {
      timeout: 8000,
    });
    return id;
  };
  try {
    const doc = await readSkill(
      put(join(home, "private/codex/SKILL.md"), skill("writer")),
      home,
      [{ agent: "codex" }],
      AbortSignal.timeout(5000),
    );
    const { id, version } = doc.info;
    store.skills.change(
      target,
      { id, version, action: "bind", scope: "project", agent: "codex", enabled: true },
      doc,
    );
    const first = await wait(
      await controller.start({
        collaboration: "solo",
        task: "must keep private note",
        primary: "codex",
      }),
    );
    const next = await wait(
      await controller.start({
        task: "please verify output. never publish.",
        collaboration: "solo",
        primary: "codex",
        followUp: first,
      }),
    );
    const preview = controller.relayPreview({ from: next, recipient: "opencode" });
    expect(preview).toMatchObject({
      capabilities: { shell: true, shellRequiresApproval: true, commandApproval: true },
      goal: "must keep private note",
      acceptance: expect.stringContaining("verify"),
      constraints: expect.stringContaining("never publish"),
      skills: [{ id, version, selected: true }],
    });
    const handoff = {
      from: next,
      recipient: "opencode",
      body: "Share this text only.",
      mounts: [],
      readOnly: true,
    };
    const input = { followUp: next, task: "Read the requirements", primary: "opencode", handoff };
    await expect(controller.start({ ...input, primary: "codex" })).rejects.toThrow(/交接/);
    await expect(
      controller.start({
        ...input,
        handoff: { ...handoff, mounts: [{ id, version: "0".repeat(64) }] },
      }),
    ).rejects.toThrow(/技能/);
    const third = await wait(await controller.start(input));
    expect(controller.detail(third).conversation.at(-1)?.transfer).toMatchObject({
      edited: true,
      turns: 0,
    });
    expect(calls[2]).toMatchObject({ role: "plan", session: undefined, tools: 0 });
    expect(calls[2]?.prompt).toContain("Share this text only.");
    assertWithheld(calls[2]?.prompt, "cobalt");
    const fourth = await wait(
      await controller.start({
        primary: "codex",
        task: "continue with this new request",
        collaboration: "solo",
        followUp: third,
      }),
    );
    expect(calls[3]?.session).toBeUndefined();
    expect(calls[3]?.prompt).toContain("Share this text only.");
    assertWithheld(calls[3]?.prompt);
    expect(store.transferHistory(store.get(fourth), first).map((row) => row.request)).toEqual([
      "Share this text only.\nRead the requirements",
    ]);
    const fifth = await wait(
      await controller.start({
        primary: "codex",
        task: "only new text",
        followUp: fourth,
        handoff: { ...handoff, from: fourth, recipient: "codex", body: "", readOnly: false },
      }),
    );
    expect(calls[4]).toMatchObject({ session: undefined, prompt: "only new text" });
    expect(controller.relayPreview({ from: fifth, recipient: "opencode" }).goal).toBe(
      "only new text",
    );
    expect(controller.detail(fifth).conversation).toHaveLength(5);

    // Forking after an edited handoff must keep its lower history boundary as
    // well as the chosen upper one, even when we go back to the original agent.
    const fork = controller.forkChat({ root: target.project, chat: first, from: third }).id;
    const shared = controller.relayPreview({ from: fork, recipient: "codex" });
    expect(JSON.stringify(shared)).toContain("Share this text only.");
    assertWithheld(JSON.stringify(shared), "only new text");
    const child = await wait(
      await controller.start({
        primary: "codex",
        task: "branch direction",
        collaboration: "solo",
        followUp: fork,
      }),
    );
    expect(calls.at(-1)?.session).toBeUndefined();
    expect(calls.at(-1)?.prompt).toContain("Share this text only.");
    assertWithheld(calls.at(-1)?.prompt, "only new text", "continue with this new request");
    expect(store.get(child).conversation?.historyAfter).toBe(next);

    // A fresh handoff from a pending branch uses the real exchange as its
    // cutoff, rather than the synthetic id of the empty conversation.
    const early = controller.forkChat({ root: target.project, chat: first, from: next }).id;
    const relay = await wait(
      await controller.start({
        ...input,
        followUp: early,
        handoff: { ...handoff, from: early, body: "New consent" },
      }),
    );
    expect(store.get(relay).conversation?.historyAfter).toBe(next);
    await wait(
      await controller.start({
        primary: "codex",
        task: "inspect",
        collaboration: "solo",
        followUp: relay,
      }),
    );
    expect(calls.at(-1)?.prompt).toContain("New consent");
    assertWithheld(calls.at(-1)?.prompt, "Share this text only", "only new text");
  } finally {
    await controller.close();
  }
});

it("carries a selected Codex skill into OpenCode and Claude, survives restart, and retires stale sessions on detach", async () => {
  const { root, home, directory, put } = fixture();
  const cwd = await createGitProject(root, "chat", AbortSignal.timeout(15_000));
  const project = workspaceKey(cwd);
  const target = { project, chat: "draft:demo" };
  const calls: { name: string; prompt: string; session?: string | undefined }[] = [];
  const fake = (name: string): Unregistered => ({
    probe: async () => ({
      authenticated: true,
      models: [],
      version: "mock",
      quota: { status: "ok", windows: [] },
    }),
    run: async (request, emit) => {
      calls.push({ name, prompt: request.prompt, session: request.sessionId });
      emit({ type: "session", id: name + "-session" });
      return "done";
    },
  });
  const adapters = registered({
    codex: fake("codex"),
    opencode: fake("opencode"),
    claude: fake("claude"),
  });
  let store = new Store(directory);
  let controller = new DesktopController(store, adapters, { cwd, root: cwd });
  try {
    const from = put(join(home, "codex/SKILL.md"), skill("writer"));
    const doc = await readSkill(from, home, [{ agent: "codex" }], AbortSignal.timeout(5000));
    const { id, version } = doc.info;
    store.skills.change(
      target,
      { id, version, action: "bind", scope: "project", agent: "codex", enabled: true },
      doc,
    );
    const second = await readSkill(
      put(join(home, "local/SKILL.md"), skill("chat", "only for this chat")),
      home,
      [],
      AbortSignal.timeout(5000),
    );
    store.skills.change(
      target,
      {
        id: second.info.id,
        version: second.info.version,
        action: "bind",
        scope: "chat",
        agent: "",
        enabled: true,
      },
      second,
    );
    async function send(primary: string, followUp?: string, newDraft?: string) {
      const turn = await controller.start({
        task: "continue",
        primary,
        followUp,
        newDraft,
        collaboration: "solo",
      });
      await vi.waitFor(() => expect(controller.detail(turn).status).toBe("succeeded"), {
        timeout: 8000,
      });
      expect(JSON.stringify(store.get(turn))).not.toContain("cobalt");
      return turn;
    }
    const first = await send("codex", undefined, target.chat);
    expect(store.skills.bindings(target).some((b) => b.chat)).toBe(false);
    const next = await send("opencode", first);
    await controller.close();
    store = new Store(directory);
    controller = new DesktopController(store, adapters, { cwd, root: cwd });
    const another = await send("claude", next);
    const back = await send("codex", another);
    expect(calls.map((c) => c.name)).toEqual(["codex", "opencode", "claude", "codex"]);
    expect(
      calls.every((c) => c.prompt.includes("cobalt") && c.prompt.includes("only for this chat")),
    ).toBe(true);
    expect(calls.at(-1)?.session).toBe("codex-session");
    await send("opencode");
    expect(calls.at(-1)?.prompt).toBe("continue");
    store.skills.change(
      { project, chat: first },
      { id, version, action: "bind", scope: "chat", agent: "", enabled: false },
    );
    await send("codex", back);
    expect(calls.at(-1)?.session).toBeUndefined();
    expect(calls.at(-1)?.prompt).not.toContain("cobalt");
    expect(calls.at(-1)?.prompt).toContain("only for this chat");
    const later = await readSkill(
      put(join(home, "future/SKILL.md"), skill("future", "post-fork instructions")),
      home,
      [],
      AbortSignal.timeout(5000),
    );
    store.skills.change(
      { project, chat: first },
      {
        id: later.info.id,
        version: later.info.version,
        action: "bind",
        scope: "chat",
        agent: "",
        enabled: true,
      },
      later,
    );
    const fork = controller.forkChat({ root: project, chat: first, from: next }).id;
    await send("claude", fork);
    expect(calls.at(-1)?.session).toBeUndefined();
    expect(calls.at(-1)?.prompt).toContain("only for this chat");
    expect(calls.at(-1)?.prompt).not.toMatch(/post-fork instructions|cobalt/);
    expect(
      store.skills.bindings({ project, chat: fork }).filter((binding) => binding.chat),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: second.info.id, enabled: true, chat: fork }),
        expect.objectContaining({ id, enabled: false, chat: fork }),
      ]),
    );
    expect(readFileSync(from, "utf8")).toBe(skill("writer"));
    expect(resolveSkills([], [], "claude", store.get(first).skills)).toEqual([]);
  } finally {
    await controller.close();
  }
}, 40_000);
