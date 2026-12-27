import type { Status } from "../../src/run-status.js";
import type { CruiseListing, CruiseRoundListing } from "../../src/store.js";
import type {
  CruiseHistoryPage,
  CruisePage,
  DesktopApi,
  DesktopCruise,
} from "../../src/desktop/contracts.js";
import type { CruiseDialogController } from "../../src/desktop/cruise-dialog.js";

export async function flush() {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}

export function cruise(
  cruiseId: string,
  runId: string,
  status: Status = "running",
  extra: Partial<DesktopCruise> = {},
): DesktopCruise {
  return {
    cruiseId,
    runId,
    status,
    round: 1,
    maxRounds: 5,
    completedRounds: 0,
    commits: 0,
    cancelRequested: false,
    ...extra,
  };
}

export function page(pageIndex: number, cruises: CruiseListing[], hasNext = false): CruisePage {
  return { page: pageIndex, size: 10, cruises, hasNext };
}

export function historyPage(
  cruiseId: string,
  pageIndex: number,
  rounds: CruiseRoundListing[],
  hasNext = false,
): CruiseHistoryPage {
  return { cruiseId, page: pageIndex, size: 10, rounds, hasNext };
}

export function createFakeApi() {
  const cruiseCalls: Parameters<DesktopApi["cruises"]>[0][] = [];
  const historyCalls: Parameters<DesktopApi["cruiseHistory"]>[0][] = [];
  const cruisePending: PromiseWithResolvers<CruisePage>[] = [];
  const historyPending: PromiseWithResolvers<CruiseHistoryPage>[] = [];
  const api: Pick<DesktopApi, "cruises" | "cruiseHistory"> = {
    cruises: (input) => {
      cruiseCalls.push({ ...input });
      const pending = Promise.withResolvers<CruisePage>();
      cruisePending.push(pending);
      return pending.promise;
    },
    cruiseHistory: (input) => {
      historyCalls.push({ ...input });
      const pending = Promise.withResolvers<CruiseHistoryPage>();
      historyPending.push(pending);
      return pending.promise;
    },
  };
  return { api, cruiseCalls, historyCalls, cruisePending, historyPending };
}

export function nextCruise(fake: ReturnType<typeof createFakeApi>) {
  const pending = fake.cruisePending.at(-1);
  if (!pending) throw new Error("Expected a pending cruise request");
  return pending;
}

export function nextHistory(fake: ReturnType<typeof createFakeApi>) {
  const pending = fake.historyPending.at(-1);
  if (!pending) throw new Error("Expected a pending history request");
  return pending;
}

export async function openLoaded(
  controller: CruiseDialogController,
  fake: ReturnType<typeof createFakeApi>,
  cruises: CruiseListing[] = [cruise("cruise-a", "run-a")],
  hasNext = false,
) {
  controller.open();
  nextCruise(fake).resolve(page(0, cruises, hasNext));
  await flush();
}
