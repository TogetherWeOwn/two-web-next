import type { Env } from "../env";
import { catalogDb, type DealStoreSlug, loadCatalogDeals } from "./catalog";
import { gdaClient } from "./gda";
import { GDA_READ_TIMEOUT_MS, gdaDeals } from "./gda-read";

export async function loadDealsHubOffers(env: Env, refresh: boolean, store?: DealStoreSlug) {
  const local = await loadCatalogDeals(await catalogDb(env), undefined, store);
  const gda = refresh && gdaClient(env, { timeoutMs: GDA_READ_TIMEOUT_MS });
  return gda ? gdaDeals(gda, local) : local;
}
