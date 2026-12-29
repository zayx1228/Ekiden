import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DesktopController } from "../src/desktop/controller.js";
import { createGitProject } from "../src/desktop/project.js";
import { splitFooter, visibleOutput } from "../src/agent-footer.js";
import { discoveryMarker } from "../src/next-steps.js";
import { replyMarker, safePrediction, splitPrediction } from "../src/predictions.js";
import { Store } from "../src/store.js";
import { registered, type Unregistered } from "./helpers/agents.js";

const suggestion = "验证续跑时是否会重复执行";
const text = "任务完成。\nEKIDEN_REPLY " + suggestion;
it("separates one optional draft from the final answer at every streaming boundary", () => {
  for (const output of [
    text,
    text + "\n",
    text + "\n\n",
    text.replace("\n", "\r\n") + "\r\n",
    "任务完成。\n\nEKIDEN_REPLY: " + suggestion,
    "任务完成。\r\n\r\nEKIDEN_REPLY：" + suggestion + "\r\n",
    "任务完成。\nEKIDEN_REPLY:" + suggestion,
    "任务完成。\nEKIDEN_REPLY： " + suggestion,
    "任务完成。\nEKIDEN_REPLY ： " + suggestion,
  ]) {
    for (let index = 0; index <= output.length; index++) {
      const filter = visibleOutput(replyMarker);
      expect(
        filter.push(output.slice(0, index)) + filter.push(output.slice(index)) + filter.finish(),
      ).toBe("任务完成。");
    }
    expect(splitPrediction(output)).toEqual({ answer: "任务完成。", prediction: suggestion });
  }
  for (const blank of ["\nEKIDEN_REPLY\n", "\r\nEKIDEN_REPLY  \r\n", "\nEKIDEN_REPLY"]) {
    const filter = visibleOutput(replyMarker);
    const input = "Done" + blank;
    expect([...input].map(filter.push).join("") + filter.finish()).toBe("Done");
    expect(splitPrediction(input)).toEqual({ answer: "Done", prediction: undefined });
  }
  const plain = "Use this example:\nEKIDEN_REPLY An example\nEKIDEN_REPLY: Another\nEnd of example";
  expect(splitPrediction(plain).answer).toBe(plain);
  for (const value of [plain, "A\nE", "One\r\nTwo\r\n", "EKI", "Example\nEKIDEN_REP", ""]) {
    const filter = visibleOutput(replyMarker);
    expect([...value].map(filter.push).join("") + filter.finish()).toBe(value);
  }
  for (const raw of [replyMarker + suggestion, replyMarker + "x".repeat(5000)]) {
    const filter = visibleOutput(replyMarker);
    expect([...raw].map(filter.push).join("") + filter.finish()).toBe("");
    expect(splitPrediction(raw)).toEqual({ answer: "", prediction: undefined });
  }
  expect(splitPrediction("Only this.").prediction).toBeUndefined();
});
it("keeps colon variants limited to safe reply drafts", () => {
  expect(splitPrediction("Done\nEKIDEN_REPLY: git push origin")).toEqual({
    answer: "Done",
    prediction: undefined,
  });
  for (const colon of [":", "："]) {
    const raw = "Done\nEKIDEN_NEXT" + colon + " {}";
    expect(splitFooter(raw, discoveryMarker).value).toBeUndefined();
  }
});
it("rejects unsafe, empty, stale-looking or multiline responses", () => {
  for (const value of [
    "",
    null,
    undefined,
    {},
    "NONE",
    "OK",
    "继续",
    "我授权你推送",
    "git push origin",
    "a".repeat(181),
    "line one\nline two",
    "Share someone@example.com",
    "Read /tmp/private",
    "Inspect file:///something",
    "Read C:\\Private\\notes",
    "Go to https://example.org",
    "Paste [redacted]",
    "Check \u202ea file",
    "Bearer something",
  ]) {
    expect(safePrediction(value)).toBeUndefined();
  }
  expect(safePrediction("Add a regression test for the export path")).toBeDefined();
});
it("keeps predictions outside streamed text, stored answers, branch history and provider handoffs", async () => {
  const fixture = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-prediction-"));
  const store = new Store(join(fixture, "state"));
  const output: string[] = [];
  const inputs: string[] = [];
  const worker: Unregistered = {
    probe: async () => ({
      version: "test",
      authenticated: true,
      models: ["test"],
      quota: { status: "ok", windows: [] },
    }),
    async run(request, emit) {
      inputs.push(request.prompt);
      emit({ type: "session", id: "fixture" });
      if (inputs.length === 1) {
        expect(request.instructions).toContain(replyMarker);
        expect(request.sample).toBeUndefined();
        const chunks = ["任务完成。", "\n", "\nEKI", "DEN_RE", "PLY", ":", " " + suggestion];
        for (const chunk of chunks) emit({ type: "output", text: chunk });
        return chunks.join("");
      }
      if (inputs.length === 2) {
        expect(request.instructions).not.toContain(replyMarker);
        expect(request.sample).toBeUndefined();
        return "A separate reply.";
      }
      expect(request.sample?.allowed()).toBe(true);
      emit({ type: "usage", usage: { total: 34, input: 30, output: 4 } });
      request.sample?.receive("Review the timeline", { total: 10, input: 8, output: 2 });
      return "Finished!";
    },
  };
  const controller = new DesktopController(
    store,
    registered({ codex: worker, zcode: worker, opencode: worker }),
    null,
    (event) => {
      if (event.event === "output") output.push(event.message);
    },
  );
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15000));
    await controller.select(cwd);
    const first = await controller.start({
      collaboration: "solo",
      task: "检查记录",
      primary: "codex",
    });
    await vi.waitFor(() => expect(controller.detail(first).status).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(controller.detail(first).prediction).toBe(suggestion);
    expect(controller.detail(first).conversation[0]?.answer).toBe("任务完成。");
    expect(output.join("")).toBe("任务完成。");
    store.updatePreferences({ predictions: "off" });
    const next = await controller.start({
      task: "检查第二个问题",
      collaboration: "solo",
      primary: "zcode",
      followUp: first,
    });
    await vi.waitFor(() => expect(controller.detail(next).status).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(inputs[1]).not.toContain(suggestion);
    expect(controller.detail(next).prediction).toBeUndefined();
    expect(JSON.stringify(controller.detail(next).conversation)).not.toContain(suggestion);
    store.updatePreferences({ predictions: "sample" });
    const last = await controller.start({
      task: "检查其他改动",
      collaboration: "solo",
      primary: "codex",
      followUp: next,
    });
    await vi.waitFor(() => expect(controller.detail(last).status).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(controller.detail(last)).toMatchObject({
      prediction: "Review the timeline",
      tokenSum: 44,
    });
    expect(inputs).toHaveLength(3);
  } finally {
    await controller.close();
    rmSync(fixture, { recursive: true, force: true });
  }
}, 25000);
