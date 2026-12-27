import type { Adapters } from "../adapters/types.js";
import { cleanExcerpt } from "../run-logs.js";
import { providerOf } from "../accounts.js";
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

export function outline(requests: string[], reply: string, acceptance: string[]) {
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
          .split(/(?<=[。！？!?])\s*|(?<=\.)\s+/u)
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
  for (const [index, text] of requests.entries()) {
    for (const line of sentences(text)) {
      if (seen.has(line)) continue;
      if (!goal.length) goal.push(line);
      else if (decisionLine.test(line) && !openQuestion.test(line)) decisions.push(line);
      else if (accepts.test(line)) criteria.push(line);
      else if (directive.test(line)) constraints.push(line);
      else if (index === 0) goal.push(line);
      else if (index === requests.length - 1) remaining.push(line);
      else continue;
      seen.add(line);
    }
  }
  for (const line of acceptance.flatMap(sentences)) {
    if (!seen.has(line)) criteria.push(line);
    seen.add(line);
  }
  for (const line of sentences(reply)) {
    if (seen.has(line)) continue;
    seen.add(line);
    (openQuestion.test(line) ? questions : progress).push(line);
  }
  return {
    goal: excerpt(goal.join("\n"), 760),
    ...(decisions.length && { decisions: excerpt(decisions.slice(-6).join("\n"), 640) }),
    ...(abandoned.length && { abandoned: excerpt(abandoned.slice(-4).join("\n"), 520) }),
    ...(personal.length && { personal: excerpt(personal.slice(-4).join("\n"), 520) }),
    constraints: excerpt(constraints.slice(-5).join("\n"), 700),
    acceptance: excerpt(criteria.slice(-5).join("\n"), 580),
    remaining: excerpt(remaining.join("\n"), 620),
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
  const request = selected?.body ? selected.body + "\n" + run.request : run.request;
  const parts = outline(
    [...history.map((row) => row.request), request],
    run.answer ?? run.implementation ?? run.review ?? run.message ?? "",
    [...(run.subtasks?.[0]?.acceptanceCriteria ?? []), run.options.acceptance ?? ""],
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
