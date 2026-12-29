import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const role = process.argv[2];
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
let configOptions = process.env.EKIDEN_TEST_CHOICES
  ? [
      {
        id: "model",
        name: "Model",
        type: "select",
        category: "model",
        currentValue: "deepseek-v4.1-flash",
        options: [
          { value: "deepseek-v4.1-flash", name: "DeepSeek" },
          { value: "reasoner-v2", name: "Reasoner" },
          { value: "sk-fixture-secret", name: "Private" },
        ],
      },
      {
        id: "thought",
        name: "Thinking",
        type: "select",
        category: "thought_level",
        currentValue: "medium",
        options: [{ value: "xhigh", name: "Very high" }],
      },
    ]
  : undefined;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  const reply = (result) => send({ id, result });
  if (method === "initialize")
    reply({ protocolVersion: 1, agentInfo: { name: role, version: "1" } });
  else if (method === "auth/status") reply({ state: "authenticated" });
  else if (method === "session/new")
    reply({ sessionId: role, ...(configOptions && { configOptions }) });
  else if (method === "session/set_config_option" && configOptions) {
    configOptions = configOptions.map((option) =>
      option.id === params.configId ? { ...option, currentValue: params.value } : option,
    );
    reply({ configOptions });
  } else if (method === "session/prompt") {
    const marker = process.env.EKIDEN_TEST_RECONNECT;
    if (role === "reviewer" && marker && !existsSync(marker)) {
      writeFileSync(marker, params.sessionId);
      send({ id, error: { code: -32000, message: "workspace routing discovery failed" } });
      continue;
    }
    const isolated =
      process.env.EKIDEN_TEST_ISOLATE && process.cwd() !== process.env.EKIDEN_TEST_ISOLATE;
    const nextObjective = existsSync("n.txt") ? "Append to n.txt" : "Write n.txt";
    const text = {
      echo: params.prompt?.[0]?.text,
      "echo-with-followup": params.prompt?.[0]?.text + "\nEKIDEN_REPLY Compare the two solutions",
      done: JSON.stringify({ subtasks: [] }),
      planner: JSON.stringify({
        subtasks: [
          { id: "one", objective: nextObjective, acceptanceCriteria: ["Add a line"] },
          ...(isolated
            ? [
                {
                  id: "two",
                  objective: "Write other.txt",
                  acceptanceCriteria: ["Independent work"],
                },
              ]
            : []),
        ],
      }),
      worker: "RUN_CHECKS\nAdded a line to n.txt",
      "feature-planner": JSON.stringify({ feature_id: existsSync("n.txt") ? "append" : "initial" }),
      "feature-reviewer":
        "PASS\n[A1] n.txt now contains the tested number of lines." +
        (params.prompt?.[0]?.text.includes("integrationCheck")
          ? "\n[I1] initial n.txt still contains the first done line."
          : ""),
      reviewer: "PASS\nReviewed the change.",
      "ask-reviewer": params.prompt?.[0]?.text.includes("Keep the keyboard shortcut.")
        ? "PASS\nApproved with the decision."
        : "BLOCK\nNEEDS_INPUT\nShould the keyboard shortcut stay?",
    }[role];
    if (role === "worker") writeFileSync(isolated ? "other.txt" : "n.txt", "done\n", { flag: "a" });
    send({
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
    reply({ stopReason: "end_turn" });
  } else reply({});
}
