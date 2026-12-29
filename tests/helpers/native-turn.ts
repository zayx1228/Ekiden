import { createAgentTurn } from "../../src/agent.js";

/** Exercise direct routing, worker tools and native session recovery without
 * the planner protocol. Managed project chat uses createAgentTurn directly. */
export function createNativeTurn(...args: Parameters<typeof createAgentTurn>) {
  args[10] = { ...args[10], orchestrate: false };
  return createAgentTurn(...args);
}
