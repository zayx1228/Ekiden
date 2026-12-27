/** Public identity rules shared with the renderer. No validation library,
 * registration catalog or account configuration needed for display. */
const providerNames = {
  codex: "Codex",
  claude: "Claude",
  opencode: "OpenCode",
} as const;
type Provider = keyof typeof providerNames;
export const accountProviders = Object.keys(providerNames) as Provider[];
export const localAccountId = new RegExp(
  "^(" + accountProviders.join("|") + ")-local-[0-9a-f]{16}$",
);

export function providerName(id: string) {
  const provider = localAccountId.exec(id)?.[1] ?? id;
  return Object.hasOwn(providerNames, provider) ? providerNames[provider as Provider] : provider;
}
