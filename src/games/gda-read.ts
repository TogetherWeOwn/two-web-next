import { networkDestination } from "./affiliate";
import type { CatalogDeal } from "./catalog";
import type { GdaClient, GdaGame, GdaGlobalRank, GdaRegion, GdaSteamPrices } from "./gda";
import { compareGame, compareSteamPrice, REGION_BY_CURRENCY, steamAppId } from "./gda-parity";

// Flag-gated read path: /games/<slug> and /deals serve GDA's game fields and Steam
// prices, falling back per field and per offer to the catalog. Each page logs one
// `gda_read` record of labels only. Community counts and other stores stay TWO web's.

export const GDA_READ_TIMEOUT_MS = 800; // A page waits, so shorter than the client default.
// No batch price lookup yet; five plus the game lookup fit a Worker's six open connections.
export const GDA_READ_DEAL_LIMIT = 5;
/** GDA serves a priced quote for up to 72 hours after its last check. */
const GDA_QUOTE_TTL_MS = 72 * 3_600_000;
const NO_LOW_CLAIM = { historicalLow: null, isHistoricalLow: false };

type Deal = Pick<CatalogDeal, "store" | "href" | "currency" | "amount" | "price" | DealClaim>;
type DealClaim = "historicalLow" | "isHistoricalLow" | "observedAt" | "validUntil";
type Game = { name: string; genres: string[]; platforms: string[]; releaseDate: string | null };
type Served<T, Base> = Omit<T, keyof Base> & Base;

const currencyFormat = (currency: string) =>
  new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "code" });

/** A UTC day the page can format, or null so the catalog's date stays. */
const releaseDay = (game: GdaGame) => {
  const release = game.display?.metadata?.first_release_date;
  if (typeof release !== "number") return null;
  const day = new Date(release * 1000).toISOString().slice(0, 10);
  return /^[1-9][0-9]{3}-/.test(day) ? day : null;
};

/** GDA's fields where it has them; an empty, missing or unusable field keeps the local value. */
function gdaGameFields<G extends Game>(local: G, remote: GdaGame): Served<G, Game> {
  const meta = remote.display?.metadata;
  return {
    ...local,
    name: remote.display?.name || local.name,
    genres: meta?.genres?.length ? meta.genres : local.genres,
    platforms: meta?.platforms?.length ? meta.platforms : local.platforms,
    releaseDate: releaseDay(remote) ?? local.releaseDate,
  };
}

/** The label to log and the offer to serve; null drops an ended sale from /deals. */
function quote<D extends Deal>(
  deal: D,
  remote: GdaSteamPrices,
  region: GdaRegion,
  salesOnly: boolean,
): [string, Served<D, Deal> | null] {
  const parity = compareSteamPrice(deal, remote, region)[0] ?? "match";
  const entry = remote.prices[0];
  // A free game GDA has no price for, an unpriced region or another currency keeps the local offer.
  if (entry?.status !== "priced" || entry.price.currency !== deal.currency) return [parity, deal];
  const { exponent, initialMinor, finalMinor } = entry.price;
  const format = currencyFormat(deal.currency);
  if (exponent !== format.resolvedOptions().maximumFractionDigits) return ["exponent", deal];
  // Only a quote checked inside the catalog offer's window, and not in the future, replaces it.
  const checked = Date.parse(entry.checkedAt ?? "");
  const until = Date.parse(deal.validUntil);
  const valid = checked >= Date.parse(deal.observedAt) && checked < until && checked <= Date.now();
  if (!valid) return ["checkedAt", deal];
  if (salesOnly && finalMinor > 0 && finalMinor >= initialMinor) return ["ended", null];
  const amount = finalMinor / 10 ** exponent;
  const same = Math.round(deal.amount * 10 ** exponent) === finalMinor;
  // The catalog's low-price claims describe its own amount, so a new amount drops them.
  const { historicalLow, isHistoricalLow } = same ? deal : NO_LOW_CLAIM;
  const observedAt = new Date(checked).toISOString();
  const validUntil = new Date(Math.min(until, checked + GDA_QUOTE_TTL_MS)).toISOString();
  const claims = { historicalLow, isHistoricalLow, observedAt, validUntil };
  return [parity, { ...deal, amount, price: format.format(amount), ...claims }];
}

async function readDeals<D extends Deal>(
  client: GdaClient,
  deals: readonly D[],
  salesOnly = false,
) {
  const tally: Record<string, number> = {};
  let budget = GDA_READ_DEAL_LIMIT;
  const served = await Promise.all(
    deals.map(async (deal): Promise<Served<D, Deal> | null> => {
      // A network link wraps the verified Steam page; price the page it carries.
      const page = networkDestination(deal.href) ?? deal.href;
      const appId = deal.store.toLowerCase() === "steam" ? steamAppId(page) : null;
      const region = REGION_BY_CURRENCY[deal.currency];
      if (!appId || !region || budget-- <= 0) return deal;
      const result = await client.steamPrices(appId, region);
      const [label, offer] = result.ok
        ? quote(deal, result.data, region, salesOnly)
        : [result.reason, deal];
      tally[label] = (tally[label] ?? 0) + 1;
      return offer;
    }),
  );
  return [served.filter((deal) => deal !== null), tally] as const;
}

const log = (
  slug: string | null,
  game: string[] | string | null,
  deals: Record<string, number>,
  rank?: string,
) => console.info({ event: "gda_read", slug, game, deals, ...(rank && { rank }) });

/** /deals: Steam offers priced by GDA where it can, minus sales GDA has seen end. Never throws. */
export async function gdaDeals<D extends Deal>(client: GdaClient, deals: readonly D[]) {
  try {
    const [served, tally] = await readDeals(client, deals, true);
    log(null, null, tally);
    return served;
  } catch {
    return [...deals];
  }
}

/** /games/<slug>: GDA's game fields and Steam prices, joined on the IGDB id. Never throws. */
export async function gdaGamePage<G extends Game & { deals: readonly Deal[] }>(
  client: GdaClient,
  local: G,
  igdbId: number,
  slug: string,
  ranksEnabled: boolean,
): Promise<{ game: Served<G, Game>; blended: GdaGlobalRank | null }> {
  try {
    const lookup = client.gameByIgdbId(igdbId);
    // The rank reuses the lookup's freed connection, while Steam prices are still in flight.
    const rank = ranksEnabled
      ? lookup.then((result) => (result.ok ? client.gameGlobalRank(result.data.id) : null))
      : null;
    const [remote, [deals, tally], ranked] = await Promise.all([
      lookup,
      readDeals(client, local.deals),
      rank,
    ]);
    const blended = ranked?.ok ? ranked.data : null;
    const label = ranked && (ranked.ok ? (blended ? "served" : "unranked") : ranked.reason);
    log(
      slug,
      remote.ok ? compareGame(local, remote.data) : remote.reason,
      tally,
      label ?? undefined,
    );
    return { game: { ...(remote.ok ? gdaGameFields(local, remote.data) : local), deals }, blended };
  } catch {
    return { game: local, blended: null };
  }
}
