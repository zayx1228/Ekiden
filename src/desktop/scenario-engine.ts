import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import { AGENTS } from "../agents/registry.js";
import type { Adapters } from "../adapters/types.js";
import { Store } from "../store.js";
import {
  scenarioRequest,
  stepCapture,
  type DemoStep,
  type Scenario,
  type ScenarioResult,
} from "../scenarios.js";
import { t } from "../i18n.js";
import { desktopUrl, openWindow } from "./window.js";
import { scenarioFrame } from "./scenario-frame.js";
import { DesktopController } from "./controller.js";
import { createGitProject } from "./project.js";

const denied = async (): Promise<never> => {
  throw new Error("Disabled in an acceptance scenario");
};
const providers: Adapters = Object.fromEntries(
  Object.entries(AGENTS).map(([id, spec]) => [id, { spec, run: denied, probe: denied }]),
);
const target = z.strictObject({ path: z.string(), root: z.string().optional() });
const noCommands = () => new Error(t("演示中只能操作示例项目。"));

/** A demo window is never a project IPC sender. Give it a private controller
 * and a narrow set of real desktop operations. No providers can be launched. */
export class ScenarioEngine {
  private sessions = new Map<
    Electron.WebContents,
    (action: string, value: unknown) => Promise<unknown>
  >();
  private active = false;
  private closing = false;
  private signature?: Promise<string>;
  constructor(
    private store: Store,
    private assets: string,
  ) {}
  has(event: IpcMainInvokeEvent) {
    return this.sessions.has(event.sender);
  }
  dispatch(event: IpcMainInvokeEvent, channel: string, value: unknown) {
    if (event.senderFrame?.url !== desktopUrl || event.senderFrame.parent) throw noCommands();
    return this.sessions.get(event.sender)?.(channel, value);
  }
  private build() {
    return (this.signature ??= (async () => {
      const hash = createHash("sha256");
      for (const file of [
        "index.html",
        "styles.css",
        "settings.css",
        "cruises.css",
        "studio.css",
        "details.css",
        "cruise-scene.css",
        "delivery.css",
      ])
        hash.update(await readFile(join(this.assets, file)));
      for (const file of [
        "preload.cjs",
        "renderer.js",
        "renderer.css",
        "fonts.css",
        "main.js",
        "controller.js",
        "scenario-engine.js",
        "scenario-frame.js",
      ])
        hash.update(await readFile(join(import.meta.dirname, file)));
      hash.update(await readFile(join(import.meta.dirname, "build.json")).catch(() => ""));
      return hash.digest("hex");
    })());
  }
  async auto() {
    const pending = this.store.scenarios().filter((item) => item.enabled);
    if (!pending.length) return;
    const build = await this.build();
    for (const item of pending) {
      if (this.active || this.closing) break;
      if (item.latest?.build === build) continue;
      try {
        await this.change({ action: "run", id: item.id });
      } catch {
        // One unavailable fixture should not prevent other enabled checks.
        if (this.closing) break;
        this.store.changeScenario(item.id, {
          build,
          at: Date.now(),
          pictures: [],
          failed: { step: 1, issue: "launch" },
        });
      }
    }
  }
  stop() {
    this.closing = true;
    for (const contents of this.sessions.keys())
      if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
  }
  async change(value: unknown) {
    const input = scenarioRequest.parse(value);
    if (this.active || this.closing) throw new Error(t("请等待当前验收结束。"));
    if (input.action === "remove" || input.action === "set") {
      this.store.changeScenario(input.id, input.action === "remove" ? null : input.enabled);
      return;
    }
    this.active = true;
    try {
      const build = await this.build();
      if (input.action === "record") {
        const baseline = await this.run({ name: input.name }, build);
        if (!baseline || !baseline.steps.length || this.closing) return;
        const item: Scenario = { id: randomUUID(), name: input.name, enabled: true, ...baseline };
        this.store.changeScenario(item.id, item);
        // Only a fresh playback can pass acceptance. Recording alone is not proof.
        const replay = await this.run(item, build);
        if (replay && !this.closing) this.store.changeScenario(item.id, replay.baseline);
      } else {
        const item = this.store.scenario(input.id);
        const replay = await this.run(item, build);
        if (replay && !this.closing) this.store.changeScenario(input.id, replay.baseline);
      }
    } finally {
      this.active = false;
    }
  }

  private async run(spec: Scenario | { name: string }, build: string) {
    const sample = "steps" in spec ? spec : undefined;
    const temp = await mkdtemp(join(await realpath(tmpdir()), "ekiden-acceptance-"));
    const fixture = new Store(join(temp, "fixture"));
    const controller = new DesktopController(fixture, providers);
    let win: BrowserWindow | undefined;
    const steps: DemoStep[] = [];
    const result: ScenarioResult = { build, at: Date.now(), pictures: [] };
    const info = await readFile(join(import.meta.dirname, "build.json"), "utf8").catch(() => "{}");
    const built = z
      .object({ revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) })
      .safeParse(JSON.parse(info));
    if (built.success) result.revision = built.data.revision;
    const prefs = this.store.preferences();
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    let sequence = 0;
    const pending = new Set<Promise<unknown>>();
    try {
      const project = async () => {
        const path = await createGitProject(
          temp,
          "Studio-" + ++sequence,
          AbortSignal.timeout(15000),
        );
        await writeFile(join(path, "README.md"), "# Ekiden\n\nA local sample project.\n");
        await writeFile(join(path, "index.ts"), "export const greeting = 'Ekiden';\n");
        return controller.select(path);
      };
      await project();
      if (this.closing) return;
      const window = (win = openWindow(this.assets, {
        record: !sample,
        width: sample?.width ?? 1120,
        height: sample?.height ?? 760,
      }));
      window.setTitle(t("操作验收 · 示例项目"));
      const page = window.webContents;
      const end = Promise.withResolvers<boolean>();
      const finish = (saved: boolean) => {
        if (!done) {
          done = true;
          end.resolve(saved);
        }
      };
      const fail = () => {
        if (!done && sample) {
          result.failed = {
            step: Math.min(steps.length + 1, sample.steps.length),
            issue: "timeout",
          };
          finish(true);
        } else finish(false);
      };
      page.on("page-title-updated", (event) => event.preventDefault());
      page.once("render-process-gone", fail);
      window.once("closed", () => (sample && !this.closing ? fail() : finish(false)));
      if (sample) timer = setTimeout(fail, 120000);
      let capturing = false;
      const handle = async (channel: string, value: unknown) => {
        if (done) throw noCommands();
        switch (channel) {
          case "preferences":
            return { ...prefs, systemLocale: app.getSystemLocale() };
          case "snapshot":
            return controller.view();
          case "list-teams":
          case "skill-summary":
            return [];
          case "create-project":
            return project();
          case "change-project":
            return controller.changeProject(value);
          case "files":
            return controller.files(target.parse(value).path);
          case "preview":
            return controller.preview(
              target.extend({ maxBytes: z.number().optional() }).parse(value).path,
            );
          case "file-index":
            return controller.fileIndex();
          case "git":
            return controller.git(undefined, undefined);
          case "navigate": {
            const id = z.strictObject({ root: z.string() }).parse(value);
            const match = fixture.savedProjects().find((row) => row.root === id.root);
            if (!match) throw noCommands();
            await controller.select(match.cwd);
            page.send("desktop:navigate", { chat: null, wasWelcome: true });
            return;
          }
          case "scenario-session":
            return { name: spec.name, steps: sample?.steps };
          case "scenario-capture": {
            if (capturing || steps.length >= 24) throw noCommands();
            const step = stepCapture.parse(value);
            const expected = sample?.steps[steps.length];
            if (sample && (step.action !== expected?.action || step.agent !== expected.agent))
              throw noCommands();
            capturing = true;
            try {
              const picture = await scenarioFrame(page);
              if (done || page.isDestroyed()) return;
              const jpeg = picture
                ? "data:image/jpeg;base64," +
                  picture.resize({ width: 960 }).toJPEG(78).toString("base64")
                : undefined;
              if (!sample && (!jpeg || step.issue)) throw new Error(t("无法获取验收截图"));
              if (!jpeg && !step.issue) step.issue = "capture";
              steps.push(step);
              result.pictures.push(jpeg ?? "");
              if (step.issue) {
                result.failed = {
                  step: steps.length,
                  issue: step.issue,
                  ...(jpeg && { picture: jpeg }),
                };
                if (sample) finish(true);
              }
            } finally {
              capturing = false;
            }
            return;
          }
          case "scenario-done":
            if (steps.length && !capturing && (!sample || steps.length === sample.steps.length))
              finish(true);
            return;
          default:
            throw noCommands();
        }
      };
      this.sessions.set(page, (channel, value) => {
        const task = handle(channel, value);
        pending.add(task);
        void task.then(
          () => pending.delete(task),
          () => pending.delete(task),
        );
        return task;
      });
      await window.loadURL(desktopUrl);
      const saved = await end.promise;
      if (!saved || this.closing) return;
      const [width, height] = window.isDestroyed()
        ? [sample?.width ?? 1120, sample?.height ?? 760]
        : window.getSize();
      return { steps, width: width!, height: height!, baseline: result };
    } finally {
      if (timer) clearTimeout(timer);
      done = true;
      if (win && !win.isDestroyed()) {
        this.sessions.delete(win.webContents);
        win.destroy();
      }
      for (const page of this.sessions.keys()) if (page.isDestroyed()) this.sessions.delete(page);
      await Promise.allSettled(pending);
      await controller.close();
      await rm(temp, { recursive: true, force: true, maxRetries: 4 });
    }
  }
}
