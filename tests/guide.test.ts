import { readFileSync, readdirSync } from "node:fs";
import { posix as path, sep } from "node:path";

import { DOMParser } from "@xmldom/xmldom";
import MarkdownIt from "markdown-it";
import { expect, it } from "vitest";

import { compatibility } from "../scripts/compatibility.js";
import { markdownHeadingSlug } from "../src/desktop/markup.js";

const md = new MarkdownIt({ html: true });
const pages = [
  "README.md",
  "README.zh-CN.md",
  "CONTRIBUTING.md",
  "CONTRIBUTING.zh-CN.md",
  "AGENTS.md",
  "SECURITY.md",
  "SECURITY.zh-CN.md",
  "PRIVACY.md",
  "PRIVACY.zh-CN.md",
  "CHANGELOG.md",
  "CHANGELOG.zh-CN.md",
  "CODE_OF_CONDUCT.md",
  ...readdirSync("examples")
    .filter((file) => file.endsWith(".md"))
    .map((file) => "examples/" + file),
  ...readdirSync("docs", { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".md"))
    .map((file) => "docs/" + file.replaceAll(sep, "/")),
];

function inspect(file: string) {
  const anchors = new Set<string>();
  const targets = new Set<string>();
  const tokens = md.parse(readFileSync(file, "utf8"), {});
  for (const [i, token] of tokens.entries()) {
    if (token.type === "heading_open") {
      const title = md.renderer.renderInlineAsText(tokens[i + 1]?.children ?? [], md.options, {});
      const base = markdownHeadingSlug(title);
      let name = base;
      for (let suffix = 1; anchors.has(name); suffix++) name = base + "-" + suffix;
      anchors.add(name);
    }
    for (const item of [token, ...(token.children ?? [])]) {
      for (const attribute of ["href", "src"]) {
        const link = item.attrGet(attribute);
        if (typeof link === "string") targets.add(link);
      }
      // The README and dark/light screenshots also use inline HTML.
      if (item.type.startsWith("html_"))
        for (const [, link] of item.content.matchAll(/\b(?:href|src|srcset)="([^"]+)"/g))
          targets.add(link!);
    }
  }
  return { anchors, targets };
}

it("keeps both compatibility tables in sync with the adapter and account registries", () => {
  for (const zh of [false, true]) {
    const file = "docs/COMPATIBILITY" + (zh ? ".zh-CN" : "") + ".md";
    expect(readFileSync(file, "utf8").replaceAll("\r\n", "\n"), "Run pnpm docs:compat").toBe(
      compatibility(zh),
    );
  }
});

const index = new Map(pages.map((file) => [file, inspect(file)]));

function hasFragment(file: string, fragment: string) {
  if (!file.endsWith(".svg")) return index.get(file)?.anchors.has(fragment);
  const svg = new DOMParser().parseFromString(readFileSync(file, "utf8"), "image/svg+xml");
  return svg.getElementById(fragment) !== null;
}

it("resolves local guide links, screenshots and section links with exact filename casing", () => {
  const entries = new Map<string, Set<string>>();
  const contains = (parent: string, name: string) => {
    if (!entries.has(parent)) entries.set(parent, new Set(readdirSync(parent)));
    return entries.get(parent)!.has(name);
  };
  const broken: string[] = [];
  for (const [file, { targets }] of index) {
    for (const link of targets) {
      if (/^(?:[a-z]+:|\/\/)/i.test(link)) continue;
      const [target, fragment] = decodeURIComponent(link).split("#");
      const dest = target ? path.join(path.dirname(file), target) : file;
      const exists = dest
        .split("/")
        .every(
          (part, i, parts) => part !== ".." && contains(parts.slice(0, i).join("/") || ".", part),
        );
      const empty = !link.trim() || link === "#";
      if (empty || !exists || (fragment && !hasFragment(dest, fragment)))
        broken.push(file + " → " + link);
    }
  }
  expect(broken).toEqual([]);
});

it("lets readers switch languages without losing the current guide topic", () => {
  for (const file of pages.filter((page) => /^docs\/(?:guide|cli)\//.test(page))) {
    const peer = path
      .basename(file)
      .replace(/(?:\.zh-CN)?\.md$/, file.endsWith(".zh-CN.md") ? ".md" : ".zh-CN.md");
    expect(index.get(file)?.targets, file).toContain("./" + peer);
  }
});

function commandBlocks(file: string) {
  return md
    .parse(readFileSync(file, "utf8"), {})
    .filter((token) => token.type === "fence" && ["sh", "powershell"].includes(token.info.trim()))
    .map((token) => token.content.trim());
}

it("keeps live CLI requests and overnight launches in separate copyable blocks", () => {
  for (const suffix of [".md", ".zh-CN.md"]) {
    const chats = commandBlocks("docs/CLI" + suffix).filter((block) =>
      block.includes("pnpm start run "),
    );
    const launches = commandBlocks("docs/cli/autopilot" + suffix).filter((block) =>
      block.includes("node dist/cli.js autopilot "),
    );
    expect(chats.length).toBeGreaterThanOrEqual(4);
    expect(launches.length).toBeGreaterThanOrEqual(2);
    expect(launches[0]).toContain("--max-rounds 1");
    expect(launches[0]).not.toContain("--mad-run");
    expect(launches.some((block) => block.includes("--mad-run"))).toBe(true);
    for (const command of [...chats, ...launches]) {
      expect(command.split(/\r?\n/), command).toHaveLength(1);
      expect(command).not.toMatch(/&&|;/);
    }
  }
});

it("uses the pinned package manager and checkout commands for first-time installs", () => {
  const { packageManager } = JSON.parse(readFileSync("package.json", "utf8"));
  for (const suffix of [".md", ".zh-CN.md"]) {
    const setup = commandBlocks("README" + suffix).find((block) => block.includes("git clone"));
    expect(setup).toContain("npm install --global " + packageManager);
    expect(setup).toContain("pnpm install --frozen-lockfile");
    expect(setup).toContain("pnpm desktop");
    const matrix = readFileSync("docs/COMPATIBILITY" + suffix, "utf8");
    expect(matrix).toContain("pnpm start doctor");
    expect(matrix).not.toContain("`ekiden doctor`");
    for (const name of ["docs/CLI", "docs/guide/troubleshooting", "PRIVACY"]) {
      const page = readFileSync(name + suffix, "utf8");
      expect(page).toContain("pnpm start status --diagnostics");
      expect(page).toContain("pnpm start status RUN_ID --diagnostics");
      expect(page).not.toMatch(
        /`[^`\n]*(?:--json[^`\n]*--diagnostics|--diagnostics[^`\n]*--json)[^`\n]*`/,
      );
    }
  }
});
