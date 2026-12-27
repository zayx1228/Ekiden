import { t } from "../i18n.js";
import { dirname } from "node:path";
import { realpath } from "node:fs/promises";
import { z } from "zod";
import { isNewChatDraftId, type Store } from "../store.js";
import { discoverSkills, type Inventory } from "../skill-discovery.js";
import { readSkill } from "../skill-files.js";
import { skillChange } from "../skill-library.js";
import { knownAgentIds, knownSpec } from "../agents/registry.js";
import { mountSelection, skillRef } from "../relay.js";
import { requireTeam, teamRef } from "../teams.js";
import type { SkillCatalog, SkillTarget, SkillRef } from "../skills.js";
import type { DesktopSnapshot } from "./contracts.js";

const targetSchema = z.strictObject({
  project: z.string().max(32768),
  chat: z.union([z.literal(""), z.uuid(), z.string().refine(isNewChatDraftId)]),
});
const skillRequest = z.strictObject({
  target: targetSchema,
  refresh: z.boolean().optional(),
  change: skillChange.optional(),
});
const summaryRequest = z.strictObject({
  target: targetSchema,
  agent: z.string().max(256),
  handoff: mountSelection.optional(),
  team: teamRef.optional(),
});

export class DesktopSkills {
  private inventory: Inventory | undefined;
  private scanning: Promise<Inventory> | undefined;
  constructor(private readonly store: Store) {}

  private async discover(refresh = false) {
    if (!refresh && this.inventory) return this.inventory;
    if (!this.scanning) {
      this.scanning = discoverSkills(
        {
          projects: this.store.savedProjects(),
          directory: this.store.directory,
          accounts: this.store.accounts(),
          manual: this.store.skills
            .saved()
            .filter((row) => row.info.sources.some((s) => s.agent === "ekiden"))
            .map((row) => row.info.file),
        },
        AbortSignal.timeout(20_000),
      )
        .then((result) => (this.inventory = result))
        .finally(() => {
          this.scanning = undefined;
        });
    }
    return this.scanning;
  }

  private previous(target: SkillTarget, snapshot: DesktopSnapshot): SkillRef[] {
    const current = snapshot.projects.find((p) => p.current);
    if ((current?.root ?? "") !== target.project)
      throw new Error(t("当前项目已切换，请重新打开技能库。"));
    if (!target.chat) return [];
    if (!current) throw new Error(t("请先打开项目。"));
    if (isNewChatDraftId(target.chat)) return [];
    const head = current.runs.find((r) => r.conversationId === target.chat);
    if (!head) throw new Error(t("找不到当前会话。"));
    return this.store.chatTurn(head.id).run.skills ?? [];
  }

  summary(input: unknown, snapshot: DesktopSnapshot) {
    const { target, agent, handoff, team } = summaryRequest.parse(input);
    const previous = this.previous(target, snapshot);
    // Explicitly empty lists intentionally suppress inherited skills.
    const fixed = handoff ?? (team && requireTeam(this.store.teams(), team).mounts);
    const refs = fixed
      ? this.store.skills.selected(fixed, handoff ? "handoff" : "reusable")
      : this.store.skills.active(target, agent, previous);
    if (!refs.length) return [];
    const names = new Map(this.store.skills.available(refs).map(({ id, name }) => [id, name]));
    return refs.map((ref) => names.get(ref.id)!).filter(Boolean);
  }

  preview(input: unknown) {
    const { id, version } = skillRef.parse(input);
    const saved = this.store.skills.document(id);
    const doc = saved?.info.version === version ? saved : this.inventory?.documents.get(id);
    if (!doc || doc.info.version !== version) throw new Error(t("技能版本已变化，请刷新后再试。"));
    return doc.content;
  }

  async importFile(file: string) {
    const document = await readSkill(
      file,
      await realpath(dirname(file)),
      [{ agent: "ekiden" }],
      AbortSignal.timeout(5000),
    );
    const { id, version } = document.info;
    this.store.skills.change({ project: "", chat: "" }, { id, version, action: "save" }, document);
    if (!this.inventory?.documents.has(id)) this.inventory?.documents.set(id, document);
  }

  async catalog(
    input: unknown,
    snapshot: () => DesktopSnapshot,
    notify: () => void,
  ): Promise<SkillCatalog> {
    const { target, refresh, change } = skillRequest.parse(input);
    const inventory = await this.discover(refresh);
    const view = snapshot();
    const previous = this.previous(target, view);
    const db = this.store.skills;
    // A known target can be configured before installation. Project declarations
    // take precedence and never copy per-account identities into bindings.
    const targets = new Map(knownAgentIds.map((id) => [id, knownSpec(id)!.label]));
    for (const { id, label } of view.agents) targets.set(id, label);
    if (change) {
      if (change.action === "bind" && change.agent && change.enabled && !targets.has(change.agent))
        throw new Error(t("未注册的 Agent。"));
      db.change(target, change, inventory.documents.get(change.id));
      notify();
    }
    const entries: SkillCatalog["entries"] = [];
    const saved = new Set<string>();
    for (const { info, archived } of db.saved()) {
      const source = inventory.documents.get(info.id);
      entries.push({
        ...info,
        archived,
        saved: true,
        sourceState: !source
          ? "missing"
          : source.info.version === info.version
            ? "current"
            : "changed",
        ...(source && { sources: source.info.sources, availableVersion: source.info.version }),
      });
      saved.add(info.id);
    }
    for (const { info } of inventory.documents.values())
      if (!saved.has(info.id))
        entries.push({ ...info, archived: false, saved: false, sourceState: "current" });
    return {
      agents: Array.from(targets, ([id, label]) => ({ id, label })),
      entries,
      previous,
      bindings: db.bindings(target),
      mcp: inventory.mcp,
      warnings: inventory.warnings,
    };
  }
}
