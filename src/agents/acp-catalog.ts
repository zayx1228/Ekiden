/** Curated ACP agents. Pure data: ids, labels and launch commands copied from
 * the official registry (https://agentclientprotocol.com/registry). No code is
 * copied from any agent; adding an agent here never touches core logic.
 *
 * `runner: true` marks package-runner commands (npx/uvx) that download on
 * first use. They never auto-register; the doctor shows their command and
 * users opt in via ekiden.json `agents`. Direct binaries register as
 * soon as the CLI is found on PATH. */

export interface AcpCatalogEntry {
  id: string;
  label: string;
  command: readonly string[];
  env?: Record<string, string> | undefined;
  /** Package-runner command; opt-in only, it downloads on first use. */
  runner?: boolean | undefined;
}

export const ACP_CATALOG: readonly AcpCatalogEntry[] = [
  {
    id: "claude",
    label: "Claude Agent",
    command: ["npx", "@agentclientprotocol/claude-agent-acp"],
    runner: true,
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    command: ["npx", "@google/gemini-cli", "--acp"],
    runner: true,
  },
  {
    id: "github-copilot-cli",
    label: "GitHub Copilot",
    command: ["npx", "@github/copilot", "--acp"],
    runner: true,
  },
  {
    id: "cursor",
    label: "Cursor",
    command: ["cursor-agent", "acp"],
  },
  {
    id: "kimi-code",
    label: "Kimi Code",
    command: ["npx", "@moonshot-ai/kimi-code", "acp"],
    runner: true,
  },
  {
    id: "qwen-code",
    label: "Qwen Code",
    command: ["npx", "@qwen-code/qwen-code", "--acp", "--experimental-skills"],
    runner: true,
  },
  {
    id: "kiro",
    label: "Kiro",
    command: ["kiro-cli", "acp"],
  },
  {
    id: "antigravity",
    label: "Google Antigravity",
    command: ["agy", "acp"],
  },
  {
    id: "grok-build",
    label: "Grok Build",
    command: ["npx", "@xai-official/grok", "agent", "stdio"],
    runner: true,
  },
  {
    id: "goose",
    label: "Goose",
    command: ["goose", "acp"],
  },
  {
    id: "auggie",
    label: "Auggie",
    command: ["npx", "@augmentcode/auggie", "--acp"],
    env: { AUGMENT_DISABLE_AUTO_UPDATE: "1" },
    runner: true,
  },
];
