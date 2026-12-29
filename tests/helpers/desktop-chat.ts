import type { AgentAdapter } from "../../src/adapters/types.js";

/** A local, available subscription for desktop chat fixtures. Neither
 * planning nor execution should ever probe the user's installed agents. */
export const desktopChatProbe: AgentAdapter["probe"] = async () => ({
  authenticated: true,
  version: "fixture",
  models: ["opencode-go/deepseek-v4.1-flash"],
  quota: { status: "ok", windows: [{ name: "weekly", usedPercent: 20 }] },
});
