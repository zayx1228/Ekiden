import { expect, it } from "vitest";
import { chatExample } from "../scripts/example-chat.js";
import { compileTestCli } from "./helpers/compile-test-cli.js";

it("steers only the live CLI attempt, stops before replanning and keeps the next two turns in one chat", async () => {
  const cli = compileTestCli();
  try {
    const { current, question, quick } = await chatExample(cli.entry, () => {});
    expect(current.attempts.map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "plan",
      "implement",
    ]);
    expect(question.run.conversation).toMatchObject({ id: current.run.id, parent: current.run.id });
    expect(quick.run.conversation).toMatchObject({ id: current.run.id, parent: question.run.id });
    expect(quick.run.verification).toBe("agent");
  } finally {
    cli.dispose();
  }
}, 90_000);
