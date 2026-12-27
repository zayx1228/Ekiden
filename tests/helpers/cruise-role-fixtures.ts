/** Shared candidate inputs for the IPC projection and desktop form tests. */
export const plainLabel = "本机开发";

/** Credential-bearing wording shared by authentication, token and key cases. */
export const credentialProbes = {
  basic: "Basic dTpw",
  auth: "Auth dTpw",
  apiToken: "apiToken dTpw",
  apiTokenTitle: "APIToken dTpw",
  apiTokenUpper: "APITOKEN dTpw",
  apiTokenLower: "apitoken dTpw",
  apiTokenMixed: "ApiToKeN dTpw",
  token: "token dTpw",
  key: "key dTpw",
  secret: "secret dTpw",
  accessKey: "accessKey dTpw",
  clientSecret: "clientSecret dTpw",
} as const;

/** Simple names, provider/model identifiers and known effort levels. */
export const plainCandidates = [
  { label: "开发主力", model: "deepseek-v4.1-flash", effort: "xhigh" },
  { label: "Codex (codex-work)", model: "opencode-go/glm-5", effort: "max" },
  { label: "开发/审查", model: "hf.co/org/model", effort: "medium" },
  { label: "开发/审查", model: "hf.co/org/model", effort: "xhigh" },
  { label: "本地 Reviewer 2.0", model: "deepseek-v4.1-flash", effort: "none" },
  { label: "本地 Reviewer 2.0", model: "openrouter.ai/qwen/qwen3-coder", effort: "low" },
  { label: "Asian Reviewer", model: "provider/basic-v2.1", effort: "high" },
  { label: "Monkey", model: "Turkey", effort: "high" },
  { label: "fallback-agent", model: "gpt-6.3-astra", effort: "minimal" },
  { label: "fallback-agent", model: "gpt-6.3-astra", effort: "none" },
] as const;
