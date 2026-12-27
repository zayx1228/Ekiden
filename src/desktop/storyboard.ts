import type { CruiseResult, DesktopApi, GitFileStat } from "./contracts.js";
import type { DemoStep } from "../scenarios.js";

export type Scene = {
  item: CruiseResult;
  capture?: {
    id: string;
    name: string;
    step: DemoStep;
    index: number;
    passed: boolean;
    at: number;
    failedStep: boolean;
  };
};
type Recordings = Awaited<ReturnType<DesktopApi["scenarios"]>>;

export function storyboard(items: CruiseResult[], recordings: Recordings): Scene[] {
  const scenes: Scene[] = [];
  const byRevision = new Map<string, Recordings>();
  for (const recording of recordings) {
    const revision = recording.latest?.revision;
    if (!revision) continue;
    const matches = byRevision.get(revision) ?? [];
    matches.push(recording);
    byRevision.set(revision, matches);
  }
  const ordered = items
    .flatMap((row) => [...(row.earlier ?? []), row])
    .filter((item) => item.commit)
    .sort((a, b) => (a.round ?? 0) - (b.round ?? 0));
  for (const item of ordered) {
    scenes.push({ item });
    // The latest check must match this exact build. A nearby timestamp or
    // similar task name is not enough to associate a recording with a run.
    for (const row of byRevision.get(item.commit!) ?? []) {
      const end = row.latest?.failed?.step ?? row.steps.length;
      row.steps.slice(0, end).forEach((step, index) => {
        scenes.push({
          item,
          capture: {
            step,
            index,
            id: row.id,
            name: row.name,
            passed: !row.latest?.failed,
            at: row.latest!.at,
            failedStep: row.latest?.failed?.step === index + 1,
          },
        });
      });
    }
  }
  return scenes;
}

/** Keep a long cruise around one minute by sampling its full timeline.
 * A failed step takes precedence in each interval. All clips stay accessible. */
export function shortStory(all: Scene[]) {
  const max = 20;
  if (all.length <= max) return all;
  const clips = [all[0]!];
  const width = (all.length - 2) / (max - 2);
  for (let i = 0; i < max - 2; i++) {
    const group = all.slice(1 + Math.floor(i * width), 1 + Math.floor((i + 1) * width));
    clips.push(group.find((s) => s.capture?.failedStep) ?? group[Math.floor(group.length / 2)]!);
  }
  clips.push(all.at(-1)!);
  return clips;
}

export function presentable(path: string) {
  return /\.(?:html?|md|markdown|txt|docx|pdf|pptx|xlsx|csv|tsv|png|gif|webp|bmp|jpe?g)$/i.test(
    path,
  );
}

export function highlights(files: GitFileStat[]) {
  const rank = (file: GitFileStat) => {
    if (file.status === "D") return 0;
    if (/\.(?:html?|pptx|docx|xlsx|pdf|png|gif|webp|jpe?g)$/i.test(file.path)) return 3;
    return presentable(file.path) ? 2 : 1;
  };
  return [...files].sort((a, b) => rank(b) - rank(a) || (b.added ?? 0) - (a.added ?? 0));
}

export function partOfFrame(left: number, top: number, x: number, y: number) {
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  const startX = clamp(Math.min(left, x));
  const startY = clamp(Math.min(top, y));
  const width = clamp(Math.max(left, x)) - startX;
  const height = clamp(Math.max(top, y)) - startY;
  return { left: startX, top: startY, width, height };
}
