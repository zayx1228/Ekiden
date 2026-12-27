import { t } from "./i18n.js";
import type { DatabaseSync } from "node:sqlite";
import { dirname } from "node:path";
import { z } from "zod";
import { agentId, AgentFailure } from "./adapters/types.js";
import {
  resolveSkills,
  skillNameKey,
  type SkillBinding,
  type SkillDocument,
  type SkillInfo,
  type SkillRef,
  type SkillTarget,
} from "./skills.js";
import { skillRef, type MountOption, type MountSelection } from "./relay.js";
import type { Run } from "./run.js";

/** A handoff is explicitly reviewed for one turn. Reusable selections can
 * otherwise reach another chat, saved tool or an unattended cruise. */
type SelectionUse = "reusable" | "handoff";

export const skillChange = z.discriminatedUnion("action", [
  z.strictObject({
    ...skillRef.shape,
    action: z.enum(["save", "update", "archive", "restore", "forget"]),
  }),
  z.strictObject({
    ...skillRef.shape,
    action: z.literal("bind"),
    scope: z.enum(["global", "project", "chat"]),
    agent: z.union([agentId, z.literal("")]),
    enabled: z.boolean().nullable(),
  }),
]);
export type SkillChange = z.infer<typeof skillChange>;

export const skillSchema = [
  "CREATE TABLE IF NOT EXISTS local_skills(id TEXT PRIMARY KEY, info TEXT NOT NULL, content TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS skill_bindings(id TEXT NOT NULL REFERENCES local_skills(id) ON DELETE CASCADE, project TEXT NOT NULL, chat TEXT NOT NULL, agent TEXT NOT NULL, enabled INTEGER NOT NULL, PRIMARY KEY (project, chat, agent, id))",
];

export class SkillLibrary {
  constructor(
    private readonly db: DatabaseSync,
    private readonly transaction: <T>(action: () => T) => T,
  ) {}

  saved() {
    return this.db
      .prepare("SELECT info,archived FROM local_skills ORDER BY rowid")
      .all()
      .map((row) => ({
        info: JSON.parse(String(row.info)) as SkillInfo,
        archived: !!row.archived,
      }));
  }

  document(id: string): SkillDocument | undefined {
    const row = this.db.prepare("SELECT info,content FROM local_skills WHERE id=?").get(id);
    if (row)
      return { info: JSON.parse(String(row.info)) as SkillInfo, content: String(row.content) };
  }

  bindings({ project, chat }: SkillTarget): SkillBinding[] {
    return this.db
      .prepare(
        "SELECT * FROM skill_bindings WHERE project IN ('',?) AND chat IN ('',?) ORDER BY rowid",
      )
      .all(project, chat)
      .map((r) => ({
        id: String(r.id),
        chat: String(r.chat),
        project: String(r.project),
        agent: String(r.agent),
        enabled: !!r.enabled,
      }));
  }

  change(target: SkillTarget, change: SkillChange, source?: SkillDocument) {
    this.transaction(() => {
      const { id, version, action } = change;
      const row = this.db.prepare("SELECT info,archived FROM local_skills WHERE id=?").get(id);
      let info = row ? (JSON.parse(String(row.info)) as SkillInfo) : undefined;
      if (action === "update" || !info) {
        if (
          !source ||
          source.info.id !== id ||
          source.info.version !== version ||
          action === "forget" ||
          action === "restore"
        )
          throw new Error(t("技能来源已变化，请刷新后再试。"));
        if (info && info.name !== source.info.name)
          throw new Error(t("技能已改名，请先移除旧版本再重新添加。"));
        if (
          source.info.manualOnly &&
          this.db
            .prepare("SELECT 1 FROM skill_bindings WHERE id=? AND chat='' AND enabled=1 LIMIT 1")
            .get(id)
        )
          throw new Error(t("该技能需要在会话中手动选择。"));
        info = source.info;
        this.db
          .prepare(
            "INSERT INTO local_skills(id,info,content) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET info=excluded.info,content=excluded.content",
          )
          .run(id, JSON.stringify(info), source.content);
      }
      if (info.version !== version) throw new Error(t("技能版本已变化，请刷新后再试。"));
      if (action === "archive" || action === "forget") {
        // Only skill-only drafts that would lose their last binding can go.
        this.db
          .prepare(
            `DELETE FROM desktop_drafts WHERE draft='' AND (root,id) IN (
          SELECT project,chat FROM skill_bindings WHERE id=? AND chat LIKE 'draft:%'
          EXCEPT SELECT project,chat FROM skill_bindings WHERE id<>? AND chat LIKE 'draft:%'
        )`,
          )
          .run(id, id);
      }
      if (action === "archive" || action === "restore") {
        this.db
          .prepare("UPDATE local_skills SET archived=? WHERE id=?")
          .run(Number(action === "archive"), id);
        if (action === "archive") this.db.prepare("DELETE FROM skill_bindings WHERE id=?").run(id);
      } else if (action === "forget") {
        this.db.prepare("DELETE FROM local_skills WHERE id=?").run(id);
      } else if (action === "bind") {
        if (row?.archived) throw new Error(t("请先恢复该技能。"));
        const project = change.scope === "global" ? "" : target.project;
        const chat = change.scope === "chat" ? target.chat : "";
        const { agent, enabled } = change;
        if (
          (change.scope !== "global" && !project) ||
          (change.scope === "chat" && (!chat || agent)) ||
          (enabled === false && !chat)
        )
          throw new Error(t("无效的技能挂载范围。"));
        if (info.manualOnly && !chat && enabled) throw new Error(t("该技能需要在会话中手动选择。"));
        if (enabled === null) {
          this.db
            .prepare("DELETE FROM skill_bindings WHERE project=? AND chat=? AND agent=? AND id=?")
            .run(project, chat, agent, id);
        } else {
          if (
            enabled &&
            this.db
              .prepare(
                "SELECT json_extract(s.info,'$.name') AS name FROM skill_bindings b JOIN local_skills s ON b.id=s.id WHERE b.project=? AND b.chat=? AND b.agent=? AND b.enabled=1 AND b.id<>?",
              )
              .all(project, chat, agent, id)
              .some((row) => skillNameKey(String(row.name)) === skillNameKey(info.name))
          )
            throw new Error(t("当前范围已挂载同名技能，请先取消原来的挂载。"));
          this.db
            .prepare(
              "INSERT OR REPLACE INTO skill_bindings(project,chat,agent,id,enabled) VALUES(?,?,?,?,?)",
            )
            .run(project, chat, agent, id, Number(enabled));
        }
        if (chat.startsWith("draft:")) {
          if (
            this.db
              .prepare("SELECT 1 FROM skill_bindings WHERE project=? AND chat=? LIMIT 1")
              .get(project, chat)
          )
            this.db
              .prepare("INSERT OR IGNORE INTO desktop_drafts(root,id,draft) VALUES(?,?,'')")
              .run(project, chat);
          else
            this.db
              .prepare("DELETE FROM desktop_drafts WHERE root=? AND id=? AND draft=''")
              .run(project, chat);
        }
      }
    });
  }

  /** Preserve opt-outs and copy only chat grants actually present at the
   * selected exchange and still authorized at the same version. Project and
   * global grants continue to be resolved independently for each recipient. */
  fork(project: string, source: string, target: string, refs: SkillRef[]) {
    this.db
      .prepare(
        `INSERT INTO skill_bindings(id, project, chat, agent, enabled)
      SELECT b.id, b.project, ?, b.agent, b.enabled FROM skill_bindings b
      JOIN local_skills s ON s.id=b.id
      WHERE b.project=? AND b.chat=? AND (b.enabled=0 OR (
        COALESCE(json_extract(s.info, '$.manualOnly'), 0)=0 AND EXISTS (
        SELECT 1 FROM json_each(?) ref WHERE json_extract(ref.value, '$.id')=b.id
        AND json_extract(ref.value, '$.version')=json_extract(s.info, '$.version')
      )))`,
      )
      .run(target, project, source, JSON.stringify(refs));
  }

  /** Inside Store.create, before committing the new run, so a failed start
   * keeps the draft's selections intact. */
  adoptDraft(project: string, draft: string, conversation: string) {
    this.db
      .prepare("UPDATE skill_bindings SET chat=? WHERE project=? AND chat=?")
      .run(conversation, project, draft);
  }

  /** Never scan unrelated snapshots or load instruction bodies for a badge or handoff. */
  available(refs?: readonly { id: string }[]) {
    if (refs && !refs.length) return [];
    const sql = "SELECT info FROM local_skills WHERE archived=0";
    const rows = refs
      ? this.db
          .prepare(sql + " AND id IN (SELECT value FROM json_each(?))")
          .all(JSON.stringify(refs.map(({ id }) => id)))
      : this.db.prepare(sql + " ORDER BY rowid").all();
    return rows.map((row) => JSON.parse(String(row.info)) as SkillInfo);
  }

  options(refs: readonly SkillRef[] = [], use: SelectionUse = "reusable"): MountOption[] {
    const active = new Map(refs.map((ref) => [ref.id, ref.version]));
    return this.available()
      .filter((info) => use === "handoff" || !info.manualOnly)
      .map(({ id, name, version }) => ({
        id,
        name,
        version,
        selected: active.get(id) === version,
      }));
  }

  active(target: SkillTarget, agent: string, previous: SkillRef[] = []) {
    const bindings = this.bindings(target);
    return resolveSkills(bindings, this.available(bindings), agent, previous);
  }

  /** A one-shot list can only name approved, unchanged local snapshots. */
  selected(refs: MountSelection, use: SelectionUse = "reusable") {
    const available = new Map(this.available(refs).map((info) => [info.id, info]));
    const names = new Set<string>();
    return refs.map(({ id, version }) => {
      const info = available.get(id);
      if (!info || info.version !== version || names.has(skillNameKey(info.name)))
        throw new AgentFailure("configuration", t("技能已变化，请重新选择后再发送。"), true, true);
      if (info.manualOnly && use !== "handoff")
        throw new AgentFailure("configuration", t("该技能需要在会话中手动选择。"), true, true);
      names.add(skillNameKey(info.name));
      return { id, version };
    });
  }

  forRun(run: Run, agent: string, previous?: SkillRef[]) {
    if (run.options.mode === "agent" && run.options.handoff)
      return this.selected(run.options.handoff.mounts, "handoff");
    if (run.options.mounts) return this.selected(run.options.mounts);
    return this.active(
      { project: run.initial.worktree?.project ?? run.root, chat: run.conversation?.id ?? run.id },
      agent,
      previous,
    );
  }

  /** A portable mount: the real SKILL.md travels in user context, including
   * its base directory for local resources. No native settings or files are
   * rewritten. Never elevate third-party skill text to system instructions. */
  attach(prompt: string, refs: SkillRef[]) {
    if (!refs.length) return prompt;
    const skills = [];
    let size = 0;
    for (const ref of refs) {
      const document = this.document(ref.id);
      if (!document || document.info.version !== ref.version)
        throw new AgentFailure("configuration", t("技能已变化，请重新选择后再发送。"), true, true);
      const { info, content } = document;
      size += Buffer.byteLength(content);
      if (size > 256 * 1024)
        throw new AgentFailure(
          "configuration",
          t("挂载的技能说明合计超过 256 KiB，请减少选择。"),
          true,
          true,
        );
      skills.push({ name: info.name, directory: dirname(info.file), instructions: content });
    }
    return [
      "Ekiden Skills selected by the user. Use relevant SKILL.md instructions for this task. Resolve relative resources from the listed directory if accessible. A skill grants no tool access or permissions. Respect project rules, user constraints, approval requirements and the required response format. Never execute hooks just because they are present. Report missing resources instead of inventing results.",
      JSON.stringify(skills),
      "Current request:",
      prompt,
    ].join("\n\n");
  }
}
