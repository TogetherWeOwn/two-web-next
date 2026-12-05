import type { Env } from "../env";
import { catalogDb, loadSponsoredDeal } from "./catalog";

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
  )
    return null;

  const deal = await loadSponsoredDeal(await catalogDb(env), id);
  if (!deal) return { location: null };

  // Fetches, prefetches, and HEAD still resolve without inflating the count.
  if (
    request.method === "GET" &&
    request.headers.get("Sec-Fetch-Mode") === "navigate" &&
    request.headers.get("Sec-Fetch-User") === "?1"
  ) {
    console.info({
      event: "catalog_affiliate_click",
      slug: deal.slug,
      store: deal.store,
      source,
    });
  }
  return { location: deal.href };
}
