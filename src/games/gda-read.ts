import { networkDestination } from "./affiliate";
import type { CatalogDeal } from "./catalog";
import type { GdaClient, GdaGame, GdaRegion, GdaSteamPrices } from "./gda";
import { compareGame, compareSteamPrice, REGION_BY_CURRENCY, steamAppId } from "./gda-parity";
import { type GamePriceBlock, gamePriceBlock } from "./price-block";

// Flag-gated read path: /games/<slug> and /deals serve GDA's game fields and Steam
// prices, falling back per field and per offer to the catalog. Each page logs one
// `gda_read` record of labels only. Community counts and other stores stay TWO web's.

export const GDA_READ_TIMEOUT_MS = 800; // A page waits, so shorter than the client default.
// Five quotes plus the game lookup fit a Worker's six open connections.
export const GDA_READ_DEAL_LIMIT = 5;
/** GDA serves a priced quote for up to 72 hours after its last check. */
const GDA_QUOTE_TTL_MS = 72 * 3_600_000;
const NO_LOW_CLAIM = { historicalLow: null, isHistoricalLow: false };

type Deal = Pick<CatalogDeal, "store" | "href" | "currency" | "amount" | "price" | DealClaim>;
type DealClaim = "historicalLow" | "isHistoricalLow" | "observedAt" | "validUntil";
type Game = { name: string; genres: string[]; platforms: string[]; releaseDate: string | null };
type Served<T, Base> = Omit<T, keyof Base> & Base;
type MappedQuote = { appId: string; result: ReturnType<GdaClient["steamPrices"]> };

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

function dealSteamId(deal: Deal) {
  // A network link wraps the verified Steam page; price the page it carries.
  return deal.store.toLowerCase() === "steam"
    ? steamAppId(networkDestination(deal.href) ?? deal.href)
    : null;
}

async function readDeals<D extends Deal>(
  client: GdaClient,
  deals: readonly D[],
  salesOnly = false,
  mapped?: MappedQuote,
) {
  const tally: Record<string, number> = {};
  let budget = GDA_READ_DEAL_LIMIT - (mapped ? 1 : 0);
  const served = await Promise.all(
    deals.map(async (deal): Promise<Served<D, Deal> | null> => {
      const appId = dealSteamId(deal);
      const region = REGION_BY_CURRENCY[deal.currency];
      if (!appId || !region) return deal;
      const shared = region === "us" && mapped?.appId === appId ? mapped.result : undefined;
      if (!shared && budget-- <= 0) return deal;
      const result = await (shared ?? client.steamPrices(appId, region));
      const [label, offer] = result.ok
        ? quote(deal, result.data, region, salesOnly)
        : [result.reason, deal];
      tally[label] = (tally[label] ?? 0) + 1;
      return offer;
    }),
  );
  return [served.filter((deal) => deal !== null), tally] as const;
}

async function readGamePriceBlock(
  client: GdaClient,
  mapped: MappedQuote,
  deals: readonly Deal[],
  deadline: number,
): Promise<GamePriceBlock | null> {
  const quote = await mapped.result;
  const entry = quote.ok ? quote.data.prices[0] : undefined;
  if (
    (entry?.status !== "priced" && entry?.status !== "no_price") ||
    (entry.price && (entry.price.currency !== "USD" || entry.price.exponent !== 2))
  ) {
    return null;
  }
  const changedAt = Date.parse(entry.changedAt ?? "");
  const checkedAt = Date.parse(entry.checkedAt ?? "");
  const age = Date.now() - checkedAt;
  if (!(changedAt <= checkedAt && age >= 0 && age <= GDA_QUOTE_TTL_MS)) return null;
  if (
    deals.some(
      (deal) =>
        deal.currency === "USD" &&
        Date.parse(deal.observedAt) > checkedAt &&
        dealSteamId(deal) === mapped.appId,
    )
  )
    return null;

  const history = await client.steamUsHistory(mapped.appId, deadline - performance.now());
  if (!history.ok || performance.now() >= deadline) return null;
  const newest = history.data[0];
  // The step chart reaches the current quote only if both reads agree on its latest change.
  if (
    newest?.status !== entry.status ||
    Date.parse(newest.observedAt) !== changedAt ||
    newest.price?.finalMinor !== entry.price?.finalMinor
  )
    return null;

  const block = gamePriceBlock(
    [
      {
        storeName: "Steam",
        price: {
          region: entry.region,
          status: entry.status,
          price: entry.price && {
            ...entry.price,
            discountPercent: entry.price.discountPercent ?? 0,
          },
          lows: null,
          provenance: {
            store: "steam",
            storeUrl: `https://store.steampowered.com/app/${mapped.appId}/`,
          },
        },
        history: history.data,
      },
    ],
    Date.now(),
  );
  return block?.chart ? block : null;
}

const log = (slug: string | null, game: string[] | string | null, deals: Record<string, number>) =>
  console.info({ event: "gda_read", slug, game, deals });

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
  priceBlockAppId: number | null = null,
): Promise<{ game: Served<G, Game>; prices: GamePriceBlock | null }> {
  try {
    const deadline = performance.now() + GDA_READ_TIMEOUT_MS;
    const appId = String(priceBlockAppId);
    const mapped = /^[1-9][0-9]{0,9}$/.test(appId)
      ? { appId, result: client.steamPrices(appId, "us") }
      : undefined;
    const [remote, [deals, tally], prices] = await Promise.all([
      client.gameByIgdbId(igdbId),
      readDeals(client, local.deals, false, mapped),
      mapped ? readGamePriceBlock(client, mapped, local.deals, deadline) : null,
    ]);
    log(slug, remote.ok ? compareGame(local, remote.data) : remote.reason, tally);
    return { game: { ...(remote.ok ? gdaGameFields(local, remote.data) : local), deals }, prices };
  } catch {
    return { game: local, prices: null };
  }
}
