import type { GdaClient, GdaGame } from "./gda";
import { compareGame, compareSteamPrice, REGION_BY_CURRENCY, steamAppId } from "./gda-parity";

// Flag-gated read path. With `gdaClient` on, /games/<slug> and /deals serve the
// Game Data API's game fields and Steam prices, falling back field by field and
// offer by offer to TWO web's catalog on any failure or timeout. Each page logs
// one `gda_read` record of mismatch labels and failure reasons, never values.
// Community counts, other stores' offers and affiliate links stay TWO web's.

/** A page waits on this, so it is shorter than the client's default. */
export const GDA_READ_TIMEOUT_MS = 800;
/** GDA has no batch price lookup yet, so this bounds each page's fan-out. */
export const GDA_READ_DEAL_LIMIT = 24;

type Deal = { store: string; href: string; currency: string; amount: number; price: string };
type Game = { name: string; genres: string[]; platforms: string[]; releaseDate: string | null };
type Tally = Record<string, number>;

const money = (currency: string, amount: number) =>
  new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "code" }).format(
    amount,
  );

const releaseDay = (game: GdaGame) => {
  const release = game.display?.metadata?.first_release_date;
  return typeof release === "number" ? new Date(release * 1000).toISOString().slice(0, 10) : null;
};

/** GDA's fields where it has them; an empty or missing field keeps the local value. */
export function gdaGameFields<G extends Game>(local: G, remote: GdaGame): G {
  const meta = remote.display?.metadata;
  return {
    ...local,
    name: remote.display?.name || local.name,
    genres: meta?.genres?.length ? meta.genres : local.genres,
    platforms: meta?.platforms?.length ? meta.platforms : local.platforms,
    releaseDate: releaseDay(remote) ?? local.releaseDate,
  };
}

async function readDeal<D extends Deal>(client: GdaClient, deal: D, tally: Tally): Promise<D> {
  const appId = steamAppId(deal.href);
  const region = REGION_BY_CURRENCY[deal.currency];
  if (!appId || !region) return deal;
  const result = await client.steamPrices(appId, region);
  const label = result.ok
    ? (compareSteamPrice(deal, result.data, region)[0] ?? "match")
    : result.reason;
  tally[label] = (tally[label] ?? 0) + 1;
  // A free game GDA has no price for, an unpriced region or another currency keeps the local offer.
  const entry = result.ok ? result.data.prices[0] : undefined;
  if (entry?.status !== "priced" || entry.price.currency !== deal.currency) return deal;
  const amount = entry.price.finalMinor / 10 ** entry.price.exponent;
  return { ...deal, amount, price: money(deal.currency, amount) };
}

async function readDeals<D extends Deal>(client: GdaClient, deals: readonly D[], tally: Tally) {
  let budget = GDA_READ_DEAL_LIMIT;
  return await Promise.all(
    deals.map((deal) =>
      deal.store.toLowerCase() === "steam" && steamAppId(deal.href) && budget-- > 0
        ? readDeal(client, deal, tally)
        : deal,
    ),
  );
}

const log = (slug: string | null, game: string[] | string | null, deals: Tally) =>
  console.info({ event: "gda_read", slug, game, deals });

/** /deals: Steam offers priced by GDA where it can. Never throws. */
export async function gdaDeals<D extends Deal>(client: GdaClient, deals: readonly D[]) {
  try {
    const tally: Tally = {};
    const served = await readDeals(client, deals, tally);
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
): Promise<G> {
  try {
    const tally: Tally = {};
    const [remote, deals] = await Promise.all([
      client.gameByIgdbId(igdbId),
      readDeals(client, local.deals, tally),
    ]);
    log(slug, remote.ok ? compareGame(local, remote.data) : remote.reason, tally);
    return { ...(remote.ok ? gdaGameFields(local, remote.data) : local), deals };
  } catch {
    return local;
  }
}
