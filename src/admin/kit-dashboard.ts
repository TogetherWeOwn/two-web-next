import { isDatabaseQueryCancellation, isDatabaseUnavailable } from "../db/errors";

export type DashboardWidgetOutage = { outage: true; reason: unknown };
export type DashboardWidgetValues<F, Z> = {
  outage: false;
  funnel: F | undefined;
  zeroSearches: Z | undefined;
};

export function resolveDashboardWidgets<F, Z>(
  funnel: PromiseSettledResult<F | undefined>,
  zeroSearches: PromiseSettledResult<Z | undefined>,
): DashboardWidgetOutage | DashboardWidgetValues<F, Z> {
  for (const settled of [funnel, zeroSearches]) {
    if (
      settled.status === "rejected" &&
      isDatabaseUnavailable(settled.reason) &&
      !isDatabaseQueryCancellation(settled.reason)
    ) {
      return { outage: true, reason: settled.reason };
    }
  }
  return {
    outage: false,
    funnel: funnel.status === "fulfilled" ? funnel.value : undefined,
    zeroSearches: zeroSearches.status === "fulfilled" ? zeroSearches.value : undefined,
  };
}
