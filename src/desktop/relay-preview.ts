import type { Adapters } from "../adapters/types.js";
import { cleanExcerpt } from "../run-logs.js";
import { providerOf } from "../accounts.js";
import { chatRequest } from "../chat-orchestration.js";
import { directive, excerpt } from "../context.js";
import type { RelayPreview } from "../relay.js";
import type { Store, Run } from "../store.js";

// Keep file names, numeric versions and URLs intact. Each sentence has a single
// owner so that unchecking a field really removes it from a generated handoff.
const personalLine =
  /\[redacted\]|(?:私人|机密|保密|隐私|身份证|手机号|家庭住址|家庭地址|密码|密钥|银行卡)(?:信息|资料|内容|数据|号码)?\s*[：:]|(?:仅供自己|请勿分享|不要转发|私人资料|私人信息)|\b(?:private|confidential|personal)(?:\s+(?:info|details|data|note))?\s*:|\b(?:do not share|for my eyes only)\b|[\w.+-]{1,64}@[\w.-]{1,190}\.[a-z]{2,32}\b|(?:^|\D)1[3-9]\d{9}(?!\d)/iu;
const abandonedLine =
  /(?:已经|已|决定|最终|我们)?(?:废弃了?|放弃了?|弃用|淘汰|否决|撤回)(?:方案|了|这|的|[ A-Za-z]|[：:])|(?:方案|尝试).{0,32}(?:已放弃|已否决|不再采用)|\b(?:ruled out|discarded|abandoned|rejected|scrapped)\b/iu;
const decisionLine =
  /采用|选用|选定|就用|决定用|定下来|敲定|同意使用|确定使用|确定采用|方案定为|选(?:第|方案)|\b(?:decided|agreed|settled on|go with|let['’]s use|we chose|use the .{0,40} approach)\b/iu;
const accepts = /验收|验证|确认|测试|审查|检查|\b(?:acceptance|verify|test|check|review)\b/iu;
const openQuestion =
  /尚未|待处理|待确认|下一步|待决定|还需要|[？?]$|\b(?:todo|next steps?|open questions?|unresolved|still need)\b/iu;

// Require a request for discussion or a plan and a generic no-edits clause. Do not
// reinterpret restrictions on named files, later work or other actions.
const discussionOnly =
  /^(?:请?(?:先|本轮|这次)(?:只读讨论|只讨论|只读分析|只聊聊)|(?:please\s+)?(?:read-only discussion|discuss only)(?: for now)?)[。.!！]?$/iu;
const toolRestriction =
  /(?:不(?:要)?|禁止|别)(?:调用|使用|运行|执行)(?:终端|命令|工具|shell)|\b(?:do not|don['’]t|never) (?:use|run|execute|call) (?:any |the )?(?:terminal|shell|commands?|tools?)\b/iu;
const planRequest =
  /^(?:(?:请|先|帮我|给出|提供|拟定|制定|列出|提出|写出|讨论)[^，,；;：:]{0,44}(?:方案|计划|思路)(?:[和与及、]验收(?:条件|标准))?|(?:please\s+)?(?:draft|outline|propose|suggest|provide|describe|give|write)\b[^,;:]{0,48}\b(?:plan|approach)(?: and acceptance criteria)?)(?:[，,；;]\s*(?:读|阅读|查看|查阅|read\b|inspect\b)[^，,；;：:]{1,180})?[。.!！]?$/iu;
const diagnosis =
  /^(?:请?先(?:帮我)?(?:找|查|分析|排查|定位)(?:一下)?(?:原因|问题|根因)|(?:please\s+)?(?:investigate|diagnose|find out why)(?: first)?)[。.!！]?$/iu;
const beforeEditing =
  /^(?:please\s+)?(?:investigate|diagnose|find out why) before (?:editing|changing|modifying) (?:any )?(?:code|files)[.!]?$/iu;
const noEdits =
  /(?:^|[，,；;]\s*)(?:请?(?:先|暂时|本轮)?(?:不要|别|不)(?:修改|改动|编辑|改)(?:任何)?(?:文件|代码)|(?:please\s+)?(?:do not|don['’]t)\s+(?:edit|modify|change)\s+(?:any\s+)?(?:files|code)(?:\s+(?:yet|for now))?)[。.!！]?$/iu;

function discussionRequests(lines: string[], seen: Set<string>) {
  const marked = new Set<string>();
  for (const [index, line] of lines.entries()) {
    if (beforeEditing.test(line) && !seen.has(line)) {
      marked.add(line);
      continue;
    }
    const match = noEdits.exec(line);
    if (!match) continue;
    const plan = match.index ? line.slice(0, match.index) : lines[index - 1];
    if (!plan || seen.has(line) || seen.has(plan)) continue;
    const simplePlan =
      planRequest.test(plan) &&
      !directive.test(plan.replace(/验收(?:条件|标准)|acceptance criteria/giu, "")) &&
      !toolRestriction.test(plan) &&
      !/后续|实施时|始终|不能|以后|全程|\b(?:later|always|during implementation)\b/iu.test(plan);
    if (!simplePlan && !discussionOnly.test(plan) && !diagnosis.test(plan)) continue;
    if (!match.index) marked.add(plan);
    marked.add(line);
  }
  return marked;
}

export function outline(
  requests: string[],
  reply: string,
  acceptance: string[],
  discussing = false,
) {
  const seen = new Set<string>();
  const decisions: string[] = [],
    abandoned: string[] = [],
    personal: string[] = [];
  // Redact multi-line secrets before splitting. Keep an entire labelled line
  // out of the suggested packet, even if it contains several sentences.
  const sentences = (text: string) =>
    cleanExcerpt(text)
      .split(/[\r\n]+/u)
      .flatMap((raw) => {
        const value = raw.trim();
        if (!value) return [];
        if (personalLine.test(value)) {
          if (!seen.has(value)) personal.push(value);
          seen.add(value);
          return [];
        }
        return value
          .split(/(?<=[。！？!?])\s*|(?<=\.)(?<!^\d{1,9}\.)\s+/u)
          .map((s) => s.trim())
          .filter((line) => {
            if (!line) return false;
            if (!abandonedLine.test(line)) return true;
            if (!seen.has(line)) abandoned.push(line);
            seen.add(line);
            return false;
          });
      });
  const goal: string[] = [],
    constraints: string[] = [],
    criteria: string[] = [],
    remaining: string[] = [];
  const progress: string[] = [],
    questions: string[] = [];
  const explicit = new Set(acceptance.flatMap(sentences));
  let discussion = new Set<string>();
  for (const [index, text] of requests.entries()) {
    const lines = sentences(text);
    const lastDiscussion = discussing && index === requests.length - 1;
    if (lastDiscussion) discussion = discussionRequests(lines, seen);
    for (const line of lines) {
      if (seen.has(line)) continue;
      // The discussion preface moves out of the goal during implementation.
      // A command restriction remains a requirement even when it mentions tests.
      if (lastDiscussion && explicit.has(line)) criteria.push(line);
      else if (toolRestriction.test(line)) constraints.push(line);
      else if (goal.every((part) => discussion.has(part))) goal.push(line);
      else if (decisionLine.test(line) && !openQuestion.test(line)) decisions.push(line);
      else if (accepts.test(line)) criteria.push(line);
      else if (directive.test(line)) constraints.push(line);
      else if (index === 0) goal.push(line);
      else if (index === requests.length - 1) remaining.push(line);
      else continue;
      seen.add(line);
    }
  }
  for (const line of explicit) {
    // Explicit acceptance from the project or team takes precedence.
    if (discussion.has(line)) discussion.clear();
    if (!seen.has(line)) criteria.push(line);
    seen.add(line);
  }
  for (const line of sentences(reply)) {
    if (seen.has(line)) continue;
    seen.add(line);
    (openQuestion.test(line) ? questions : progress).push(line);
  }
  return {
    // Excerpt observations, never the user's selected instructions. The editable
    // composer enforces its total size before dispatch, so overflow is visible.
    goal: goal.join("\n"),
    ...(discussion.size && { discussion: [...discussion] }),
    ...(decisions.length && { decisions: decisions.join("\n") }),
    ...(abandoned.length && { abandoned: excerpt(abandoned.slice(-4).join("\n"), 520) }),
    ...(personal.length && { personal: excerpt(personal.slice(-4).join("\n"), 520) }),
    constraints: constraints.join("\n"),
    acceptance: criteria.join("\n"),
    remaining: remaining.join("\n"),
    progress: excerpt(progress.join("\n"), 1200),
    questions: excerpt(questions.slice(-4).join("\n"), 440),
  };
}

/** Produce an editable local outline. Never ask a model to summarize a private
 * chat or promote its reply to an instruction without the user's review. */
export function prepareRelay(
  store: Store,
  run: Run,
  agents: Adapters,
  recipient?: string,
  fork?: string,
): RelayPreview {
  const history = store.transferHistory(run);
  const selected = run.options.handoff;
  const origin = run.activeAgent && providerOf(run.options.config, run.activeAgent);
  const request = selected?.body ? selected.body + "\n" + run.request : chatRequest(run);
  const parts = outline(
    [...history.map((row) => row.request), request],
    run.answer ?? run.implementation ?? run.review ?? run.message ?? "",
    [
      ...(run.subtasks ?? []).flatMap((task) => task.acceptanceCriteria),
      run.options.acceptance ?? "",
    ],
    run.options.intent === "discuss" && !selected,
  );
  const target = {
    project: run.initial.worktree?.project ?? run.root,
    chat: fork ?? run.conversation?.id ?? run.id,
  };
  // A pending branch points at the source turn, but it has its own grants.
  const fixed = selected?.mounts ?? run.options.mounts;
  const active = store.skills.active(target, recipient ?? origin ?? "", run.skills);
  const refs =
    fork && fixed
      ? fixed.filter((ref) =>
          active.some((grant) => ref.id === grant.id && ref.version === grant.version),
        )
      : (fixed ?? active);
  const skills = store.skills.options(refs, "handoff");
  const capabilities = recipient && agents[recipient]?.spec.capabilities;
  return {
    ...parts,
    skills,
    missing: [
      ...new Set(
        [...(run.skills ?? []), ...refs]
          .filter((ref) => !skills.some((s) => s.id === ref.id && s.selected))
          .map((ref) => ref.id),
      ),
    ].length,
    fromWorktree: !fork && !!run.initial.worktree,
    ...(capabilities && {
      capabilities: {
        shell: capabilities.shell,
        ...(capabilities.shellRequiresApproval && { shellRequiresApproval: true }),
        delegate: capabilities.delegate,
        commandApproval: !!capabilities.commandApproval,
      },
    }),
  };
}
