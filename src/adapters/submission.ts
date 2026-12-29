import { t } from "../i18n.js";
import { ProcessStopped } from "../process.js";
import { AgentFailure } from "./types.js";

/** Local validation failures must never be mistaken for a provider outage.
 * Await the host check so its bounded work settles before releasing the lease. */
export async function assertSubmission(check: () => Promise<void>, signal: AbortSignal) {
  try {
    signal.throwIfAborted();
    await check();
    signal.throwIfAborted();
  } catch (error) {
    // A cancelled Git subprocess may still own the workspace.
    if (error instanceof ProcessStopped && !error.stopped)
      throw new AgentFailure("unknown", error.message, false, true);
    if (error instanceof AgentFailure && (!signal.aborted || !error.stopped)) {
      if (error.beforeTurn) throw error;
      throw new AgentFailure(error.kind, error.message, error.stopped, true, error.response);
    }
    if (signal.aborted) throw new AgentFailure("interrupted", t("已取消"), true, true);
    throw new AgentFailure(
      "permission",
      t("无法检查工作区，请确认项目已有 Git 提交并重试。"),
      true,
      true,
    );
  }
}
