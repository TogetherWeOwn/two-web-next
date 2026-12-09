import type { Env } from "../env";
import {
  type SponsoredDealOutcome,
  setObservedSponsoredDealOutcome,
} from "../http/request-observation";
import { catalogDb, loadSponsoredDeal } from "./catalog";

function isActivatedNavigation(request: Request): boolean {
  return (
    request.method === "GET" &&
    request.headers.get("Sec-Fetch-Mode") === "navigate" &&
    request.headers.get("Sec-Fetch-User") === "?1"
  );
}

export function recordSponsoredDealOutcome(request: Request, outcome: SponsoredDealOutcome) {
  if (isActivatedNavigation(request)) setObservedSponsoredDealOutcome(request, outcome);
}

export async function resolveSponsoredOffer(request: Request, env: Env) {
  const params = new URL(request.url).searchParams;
  const [id, repeat] = params.getAll("out");
  const [source, repeatSource] = params.getAll("source");
  if (
    env.DEALS_HUB_ENABLED !== "true" ||
    repeat !== undefined ||
    repeatSource !== undefined ||
    !id ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
    (source !== "hub" && source !== "game" && source !== "store")
  ) {
    recordSponsoredDealOutcome(request, "rejected");
    return null;
  }

  let deal: Awaited<ReturnType<typeof loadSponsoredDeal>>;
  try {
    deal = await loadSponsoredDeal(await catalogDb(env), id);
  } catch (error) {
    recordSponsoredDealOutcome(request, "lookup_failed");
    throw error;
  }
  if (!deal) {
    recordSponsoredDealOutcome(request, "unavailable");
    return { location: null };
  }

  // Fetches, prefetches, and HEAD still resolve without inflating the count.
  if (isActivatedNavigation(request)) {
    setObservedSponsoredDealOutcome(request, "redirected");
    console.info({
      event: "catalog_affiliate_click",
      slug: deal.slug,
      store: deal.store,
      source,
    });
  }
  return { location: deal.href };
}
