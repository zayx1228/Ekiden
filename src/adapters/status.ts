import { clean } from "../run-logs.js";
import {
  AgentFailure,
  CatalogFailure,
  transportError,
  type Adapters,
  type AgentId,
  type AgentStatus,
  type FailureKind,
  type Quota,
} from "./types.js";

type ProbeFailure = { error: string; kind?: FailureKind | "timeout"; quota?: Quota };
export type AgentProbes = Partial<
  Record<AgentId, (AgentStatus | ProbeFailure) & { canLogin?: true }>
>;

/** Probes every adapter the runtime assembled, whatever registry it came from. */
export async function probeAgents(
  adapters: Adapters,
  cwd: string,
  signal: AbortSignal,
): Promise<AgentProbes> {
  return Object.fromEntries(
    await Promise.all(
      Object.keys(adapters).map(async (id) => {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
        try {
          return [id, await adapters[id]!.probe(cwd, deadline)] as const;
        } catch (error) {
          const kind =
            deadline.aborted || (error instanceof Error && error.name === "TimeoutError")
              ? "timeout"
              : error instanceof AgentFailure
                ? error.kind
                : transportError(error)
                  ? "transport"
                  : "unknown";
          const failure: ProbeFailure = {
            error: clean(error instanceof Error ? error.message : String(error)),
            kind,
            ...(error instanceof CatalogFailure && { quota: error.quota }),
          };
          return [id, failure] as const;
        }
      }),
    ),
  );
}
