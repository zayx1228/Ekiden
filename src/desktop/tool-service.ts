import { z } from "zod";
import type { Store } from "../store.js";
import type { RunView } from "../run.js";
import { t } from "../i18n.js";
import { historyProvider } from "../accounts.js";
import { reusableText } from "../run-logs.js";
import { previewModel, unsafe } from "./agent-preview.js";
import {
  fileTypes,
  sampleFiles,
  sampleCheck,
  toolEdit,
  toolPrompt,
  type ToolBinding,
  type ToolDraft,
} from "../personal-tools.js";
import type { LightFile, LightRequest } from "../light-task.js";

function reusable(run: RunView) {
  if (run.locked || run.status !== "succeeded" || run.options.light?.trial)
    throw new Error(t("请先完成正式稿，再保存工具。"));
}
function bindingFor(store: Store, run: RunView): ToolBinding {
  const step = store
    .attempts(run.id)
    .findLast(
      (a) =>
        a.state === "succeeded" &&
        (run.options.mode === "agent"
          ? a.phase === "agent"
          : a.phase === "implement" || a.phase === "repair"),
    );
  const owner = step?.agent ? historyProvider(run.options.config, step.agent) : undefined;
  const team = run.options.team;
  const refs = run.skills ?? run.options.mounts;
  const skills = store.skills.available(refs ?? []);
  const manual = new Set(skills.filter((skill) => skill.manualOnly).map((skill) => skill.id));
  const mounts = refs
    ?.filter((ref) => !manual.has(ref.id))
    .map(({ id, version }) => ({ id, version }));
  return {
    ...(!team &&
      owner &&
      !unsafe(owner) && {
        primary: owner,
        ...(step?.model && previewModel(step.model) === step.model && { model: step.model }),
      }),
    ...(team && { team: { id: team.id, revision: team.revision, name: team.name } }),
    ...(mounts && { mounts }),
    skills:
      mounts?.map(
        (ref) =>
          skills.find((s) => s.id === ref.id && s.version === ref.version)?.name ?? t("技能已变化"),
      ) ?? [],
  };
}

async function inspect(run: RunView, signal: AbortSignal) {
  if (!run.options.light) return;
  try {
    return await sampleFiles(run.root, signal);
  } catch {
    signal.throwIfAborted();
    return;
  }
}

export async function toolSuggestion(store: Store, run: RunView, signal: AbortSignal) {
  reusable(run);
  const sample = run.toolSample ?? (await inspect(run, signal));
  const light = run.options.light;
  // Only the user's requests along the selected turn's ancestry. Skip
  // the automatic approval prompt and never cross a private handoff,
  // collect an agent response or include edits made after this version.
  const notes = new Set<string>();
  const choices = new Set<string>();
  let cursor: RunView | undefined = run;
  for (let i = 0; cursor && i < 24; i++) {
    const parentId: string | undefined = light ? cursor.conversation?.parent : undefined;
    const parent: RunView | undefined =
      parentId && parentId !== run.conversation?.historyAfter ? store.get(parentId) : undefined;
    const approval = !cursor.options.light?.trial && parent?.options.light?.trial;
    if (
      !approval &&
      !cursor.routing?.readOnly &&
      !cursor.options.handoff?.readOnly &&
      cursor.status === "succeeded"
    ) {
      const text = reusableText(cursor.request, 4000);
      for (const line of text.split(/\r?\n/).reverse()) {
        if (
          /先问我|请先确认|需要我确认|等我确认|征求我的|ask me|check with me|wait for (?:my )?(?:approval|confirmation)/i.test(
            line,
          )
        )
          choices.add(line);
        else if (line.trim()) notes.add(line);
      }
    }
    if (
      !parent ||
      !parent.options.light ||
      parent.root !== run.root ||
      (parent.conversation?.id ?? parent.id) !== run.conversation?.id
    )
      break;
    cursor = parent;
  }
  const recipe = [...notes].reverse().join("\n") || [...choices].reverse().join("\n");
  const task =
    recipe.length <= 4000 ? recipe : recipe.slice(0, 2700) + "\n…\n" + recipe.slice(-1296);
  const draft: ToolDraft = {
    name: task.split(/[\n。.!?！]/)[0]?.slice(0, 36) ?? "",
    recipe: task,
    checks: reusableText(
      [
        run.options.acceptance,
        ...(run.subtasks?.[0]?.acceptanceCriteria ?? []),
        ...(run.ruleChecks ?? []).map((r) => r.title),
      ]
        .filter(Boolean)
        .join("\n"),
      800,
    ),
    decisions: [...choices].reverse().join(" · ").slice(0, 600),
    trial: true,
    kind: light?.kind ?? "other",
    inputs: sample?.inputs ?? [],
    outputs: sample?.outputs ?? [],
  };
  return { draft, binding: bindingFor(store, run) };
}

export async function editPersonalTool(
  store: Store,
  value: unknown,
  task: (id: string) => RunView,
  signal: AbortSignal,
) {
  const input = toolEdit.parse(value);
  if (input.action === "delete") return store.writeTool(input.ref);
  const previous = input.ref && store.requireTool(input.ref);
  if (previous && previous.source !== input.source) throw new Error(t("工具已更新，请重新选择。"));
  const run = previous ? store.describe(previous.source) : task(input.source);
  reusable(run);
  const actual = await inspect(run, signal);
  const sample = previous?.sample ?? run.toolSample ?? actual ?? { inputs: [], outputs: [] };
  const check = run.options.light ? sampleCheck(sample, actual, input.draft) : "pending";
  const restored =
    previous && input.restore
      ? store.tools(previous.id).find((item) => item.revision === input.restore)
      : undefined;
  if (input.restore && !restored) throw new Error(t("工具已更新，请重新选择。"));
  const binding: ToolBinding = input.reuse
    ? (restored?.binding ?? previous?.binding ?? bindingFor(store, run))
    : { skills: [] };
  return store.writeTool(input.ref, {
    ...input.draft,
    source: run.id,
    sample,
    check,
    binding,
    captured: Date.now(),
  });
}

export function toolHistory(store: Store, value: unknown) {
  const id = z.uuid().optional().parse(value);
  return store.tools(id).map(({ sample, ...item }) => ({
    ...item,
    prepared: toolPrompt({ ...item, sample }),
    sample: { inputs: sample.inputs, outputs: sample.outputs },
  }));
}

export function checkToolFiles(store: Store, request: LightRequest, selected: LightFile[]) {
  if (!request.tool) return;
  const tool = store.requireTool(request.tool);
  const types = fileTypes(selected.filter((f) => request.files.includes(f.id)).map((f) => f.name));
  if (tool.inputs.some((ext) => !types.includes(ext)))
    throw new Error(t("请按工具要求添加资料 · {0}", tool.inputs.join(", ")));
  if (tool.binding.mounts && request.reuse) store.skills.selected(tool.binding.mounts);
}
export function bindingForTask(store: Store, input: LightRequest) {
  if (!input.tool) return;
  const tool = store.requireTool(input.tool);
  if (!input.reuse) return tool;
  const b = tool.binding;
  if (
    (b.primary ?? "auto") !== input.primary ||
    input.team?.id !== b.team?.id ||
    input.team?.revision !== b.team?.revision
  )
    throw new Error(t("分工已经变化，请重新选择工具。"));
  if (b.mounts) store.skills.selected(b.mounts);
  return tool;
}
