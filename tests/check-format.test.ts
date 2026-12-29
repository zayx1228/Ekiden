import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("pinpoints layout changes without rewriting files or echoing source", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ekiden-format-"));
  try {
    const run = () =>
      spawnSync(process.execPath, [resolve("scripts/check-format.mjs")], {
        cwd,
        encoding: "utf8",
        windowsHide: true,
        timeout: 20_000,
      });
    const file = join(cwd, "private example.ts");
    const statements = 'const example = "private fixture text";\nconst main=2\n';
    const source =
      statements + 'type Union =\n  | "left"\n  | "right";\ntype Both =\n  & One\n  & Two;\n';
    writeFileSync(file, source);
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('private example.ts:2:11 Replace "" with " "');
    expect(result.stderr).toContain('private example.ts:2:13 Replace "" with ";"');
    expect(result.stderr).toContain('private example.ts:3:13 Replace "\\n  |" with ""');
    expect(result.stderr).toContain('private example.ts:6:12 Replace "\\n  &" with ""');
    expect(result.stderr).not.toMatch(/private fixture text|left|right|One|Two/);
    expect(readFileSync(file, "utf8")).toBe(source);
    writeFileSync(file, statements.replace("main=2", "main = 2;"));
    expect(run().status).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 45_000);
