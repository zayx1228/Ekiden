import { declaredSpec, knownSpec } from "../../src/agents/registry.js";
import type { AgentAdapter, AgentSpec } from "../../src/adapters/types.js";

/** The declaration filed for an id: a native CLI's, a catalog entry's, or an
 * ACP agent's. */
export const specFor = (id: string): AgentSpec =>
  knownSpec(id) ?? declaredSpec(id, { command: [] });

/** An adapter that has not declared what it serves. `registered` adds the
 * declaration filed for its id, so a fake carries the capabilities the real
 * adapter declares. */
export type Unregistered = Omit<AgentAdapter, "spec"> & Partial<Pick<AgentAdapter, "spec">>;

/** Registers fakes under their ids. Each entry is a view of its fake that only
 * adds the declaration: later changes to the fake stay visible, and one fake
 * may serve several ids. */
export function registered(adapters: Record<string, Unregistered>): Record<string, AgentAdapter> {
  return Object.fromEntries(
    Object.entries(adapters).map(([id, adapter]) => [
      id,
      adapter.spec ? adapter : Object.create(adapter, { spec: { value: specFor(id) } }),
    ]),
  );
}

/** These fixtures exercise managed checks, repairs and interrupted test stages.
 * Their implementers explicitly request the project suite on each edit. */
export function checkingAgents(adapters: Record<string, Unregistered>) {
  const agents = registered(adapters);
  for (const [id, agent] of Object.entries(agents)) {
    const run: AgentAdapter["run"] = async (request, emit, signal) => {
      const answer = await agent.run(request, emit, signal);
      return request.role === "implement" &&
        request.prompt.includes("RUN_CHECKS") &&
        !answer.startsWith("RUN_CHECKS\n")
        ? "RUN_CHECKS\n" + answer
        : answer;
    };
    agents[id] = Object.create(agent, { run: { value: run, configurable: true, writable: true } });
  }
  return agents;
}
