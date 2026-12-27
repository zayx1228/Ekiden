import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { projectSchema } from "../scripts/config-schema.js";
import { parseConfig } from "../src/config.js";

const read = (path: string) => readFileSync(path, "utf8");

it("ships the current project input schema with the editor association", () => {
  const path = "schemas/ekiden.schema.json";
  const schema = JSON.parse(read(path));
  expect(schema).toEqual(projectSchema());
  expect(schema.additionalProperties).toBe(false);
  expect(schema.properties).not.toHaveProperty("localAccounts");
  expect(schema.properties.roles.properties).toHaveProperty("review");
  expect(schema.properties.agents.additionalProperties.required).toContain("command");
  expect(schema.properties.agents.propertyNames.not.enum).toEqual(["auto", "constructor"]);
  expect(JSON.parse(read(".vscode/settings.json"))["json.schemas"]).toContainEqual(
    expect.objectContaining({
      url: "./" + path,
      fileMatch: expect.arrayContaining(["/ekiden.json"]),
    }),
  );
  expect(parseConfig({ $schema: "./" + path })).toEqual(parseConfig({}));
  expect(() => parseConfig({ $schema: 42 })).toThrow();
  expect(() => parseConfig({ $schema: path, role: {} })).toThrow();
});

it("uses the guide's exact declaration with the project parser and built-in catalog", async () => {
  const { ACP_CATALOG } = await import("../src/agents/acp-catalog.js");
  const { declaredAcpAdapters } = await import("../src/runtime.js");
  const input = read("examples/agent.json");
  const { agents } = parseConfig(JSON.parse(input));
  const adapter = declaredAcpAdapters(agents)["local-cursor"];
  expect(adapter?.spec.label).toBe("Local Cursor");
  expect(agents["local-cursor"]?.command).toEqual(
    ACP_CATALOG.find((x) => x.id === "cursor")?.command,
  );
  for (const locale of ["", ".zh-CN"])
    expect(read("docs/ADAPTER_GUIDE" + locale + ".md").replaceAll("\r\n", "\n")).toContain(
      input.trim().replaceAll("\r\n", "\n"),
    );
});

function source(path: string) {
  return ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
}
const bridge = source("desktop/preload.cjs");
const main = source("src/desktop/main.ts");
const decisions = source("src/desktop/window-decisions.ts");

function calls(root: ts.Node, name: string) {
  const found: ts.CallExpression[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText() === name) found.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return found;
}

function channels(root: ts.Node, call: string, prefix = "") {
  return calls(root, call).map(({ arguments: args }) => {
    const first = args[0];
    if (!first || !ts.isStringLiteral(first)) throw new Error("Dynamic IPC channel: " + call);
    return prefix + first.text;
  });
}

it("exposes exactly the declared desktop methods, arities and flags", () => {
  const contract = source("src/desktop/contracts.ts").statements.find(
    (s): s is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(s) && s.name.text === "DesktopApi",
  );
  if (!contract) throw new Error("Missing DesktopApi");
  const expected = contract.members.map((member) => {
    if (!member.name) throw new Error("Unnamed DesktopApi member");
    return [member.name.getText(), ts.isMethodSignature(member) ? member.parameters.length : null];
  });
  const expose = calls(bridge, "contextBridge.exposeInMainWorld");
  expect(expose).toHaveLength(1);
  const [name, api] = expose[0]!.arguments;
  if (!name || !ts.isStringLiteral(name) || !api || !ts.isObjectLiteralExpression(api))
    throw new Error("Expected an explicit desktop bridge");
  expect(name.text).toBe("ekiden");
  const actual = api.properties.map((member) => {
    if (!member.name) throw new Error("Unexpected preload spread");
    const fn = ts.isPropertyAssignment(member) ? member.initializer : undefined;
    return [member.name.getText(), fn && ts.isArrowFunction(fn) ? fn.parameters.length : null];
  });
  expect(actual.sort()).toEqual(expected.sort());
  // Approval tokens and trusted file drops are handled only inside preload.
  expect(channels(api, "ipcRenderer.send")).not.toContain("desktop:decision-result");
  expect(channels(api, "ipcRenderer.invoke")).not.toContain("desktop:drop-light-files");
});

it("matches IPC requests, notifications and isolated decisions in both directions", () => {
  const requests = channels(bridge, "ipcRenderer.invoke");
  const handlers = channels(main, "handle", "desktop:");
  expect(handlers.length).toBeGreaterThan(0);
  expect(new Set(handlers).size).toBe(handlers.length);
  expect(requests.sort()).toEqual(handlers.sort());
  expect(channels(bridge, "ipcRenderer.send").sort()).toEqual(
    [...channels(main, "listen", "desktop:"), ...channels(decisions, "ipc.on")].sort(),
  );
  const events = [main, decisions].flatMap((file) =>
    Array.from(file.text.matchAll(/\.send\(\s*"(desktop:[\w-]+)"/g), (m) => m[1]!),
  );
  expect(channels(bridge, "ipcRenderer.on").sort()).toEqual([...new Set(events)].sort());
});
