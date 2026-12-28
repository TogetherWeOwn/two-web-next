import type { Expiring } from "../deals-edge-policy";
import { safeRequestId } from "../http/request-log";
import type { DealsReadOutcome } from "../http/request-observation";
import { networkDestination } from "./affiliate";
import type { CatalogDeal, DiscoveryOffer } from "./catalog";
import { dealSteamId } from "./deal-steam-id";
import {
  type GdaClient,
  type GdaGame,
  type GdaGlobalRank,
  gdaClient,
  gdaRecordedLow,
  type GdaRegion,
  type GdaSteamPrices,
} from "./gda";
import { compareGame, compareSteamPrice, REGION_BY_CURRENCY, steamAppId } from "./gda-parity";
import { type OfferSelection, type SelectedOffer, selectedOffer } from "./offer-selection";
import { type GamePriceBlock, type GamePriceInput, gamePriceBlock } from "./price-block";

export const GDA_READ_TIMEOUT_MS = 800;
const GDA_QUOTE_TTL_MS = 72 * 3_600_000;
const NO_LOW_CLAIM = { historicalLow: null, isHistoricalLow: false };

const readCooldown = { until: 0 };

export function gdaReadClient(env: Parameters<typeof gdaClient>[0]) {
  return gdaClient(env, { timeoutMs: GDA_READ_TIMEOUT_MS, cooldown: readCooldown });
}

type Deal = Pick<CatalogDeal, "store" | "href" | "currency" | "amount" | "price" | DealClaim>;
type DealClaim =
  | "historicalLow"
  | "isHistoricalLow"
  | "observedAt"
  | "validUntil"
  | "regularPrice"
  | "percentOff"
  | "discountUntil";
type Game = { name: string; genres: string[]; platforms: string[]; releaseDate: string | null };
type Served<T, Base> = Omit<T, keyof Base> & Base;
export type GdaDealsRoute = "/deals" | "/deals.md";

const currencyFormat = (currency: string) =>
  new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "code" });

const releaseDay = (game: GdaGame) => {
  const release = game.display?.metadata?.first_release_date;
  if (typeof release !== "number") return null;
  const day = new Date(release * 1000).toISOString().slice(0, 10);
  return /^[1-9][0-9]{3}-/.test(day) ? day : null;
};

function gdaGameFields<G extends Game>(local: G, remote: GdaGame): Served<G, Game> {
  const meta = remote.display?.metadata;
  const genres = meta?.genres?.map((genre) => genre.trim()).filter(Boolean);
  const platforms = meta?.platforms?.map((platform) => platform.trim()).filter(Boolean);
  return {
    ...local,
    name: remote.display?.name?.trim() || local.name,
    genres: genres?.length ? genres : local.genres,
    platforms: platforms?.length ? platforms : local.platforms,
    releaseDate: releaseDay(remote) ?? local.releaseDate,
  };
}

/**
 * What a quote does to an offer: a log label, the offer to show or null to hide it, and when that
 * changes if the shown offer's own dates do not say so.
 */
type Verdict<D> = [label: string, offer: Served<D, Deal> | null, until?: string];

function quote<D extends Deal>(
  deal: D,
  remote: GdaSteamPrices,
  region: GdaRegion,
  salesOnly: boolean,
): Verdict<D> {
  const parity = compareSteamPrice(deal, remote, region)[0] ?? "match";
  const entry = remote.prices[0];
  // A named offer with no current price is off /deals. GDA never prices a free game, so
  // `no_price` says nothing about a stored zero.
  if (salesOnly && entry && entry.status !== "priced" && parity !== "free_no_price")
    return [parity, null, deal.validUntil];
  if (entry?.status !== "priced" || entry.price.currency !== deal.currency) return [parity, deal];
  const { exponent, initialMinor, finalMinor } = entry.price;
  const format = currencyFormat(deal.currency);
  if (exponent !== format.resolvedOptions().maximumFractionDigits) return ["exponent", deal];
  const checked = Date.parse(entry.checkedAt ?? "");
  const until = Date.parse(deal.validUntil);
  const now = Date.now();
  const same = Math.round(deal.amount * 10 ** exponent) === finalMinor;
  const newer = checked >= Date.parse(deal.observedAt);
  if (!((newer || same) && checked < until)) return ["checkedAt", deal];
  if (checked > now) return ["checkedAt", deal, entry.checkedAt];
  const expires = Math.min(until, checked + GDA_QUOTE_TTL_MS);
  if (expires <= now) return ["expired", deal];
  const validUntil = new Date(expires).toISOString();
  if (salesOnly && newer && finalMinor > 0 && finalMinor >= initialMinor)
    return ["ended", null, validUntil];
  const percentOff =
    finalMinor > 0
      ? Math.min(99, Math.round(((initialMinor - finalMinor) * 100) / initialMinor))
      : 0;
  const sale = percentOff > 0 && initialMinor > finalMinor;
  const discount = {
    regularPrice: sale ? format.format(initialMinor / 10 ** exponent) : null,
    percentOff: sale ? percentOff : null,
  };
  // The jobs Worker checks stores more often than GDA does. An older quote at the same price only
  // adds its discount to the newer store check.
  if (!newer) return [parity, { ...deal, ...discount, ...(sale && { discountUntil: validUntil }) }];
  const amount = finalMinor / 10 ** exponent;
  const { historicalLow, isHistoricalLow } = same ? deal : NO_LOW_CLAIM;
  const observedAt = new Date(checked).toISOString();
  const claims = { historicalLow, isHistoricalLow, observedAt, validUntil, ...discount };
  return [parity, { ...deal, amount, price: format.format(amount), ...claims }];
}

async function readDeals<D extends Deal>(
  client: GdaClient,
  deals: readonly D[],
  salesOnly = false,
) {
  const idsByRegion = new Map<GdaRegion, Set<string>>();
  const offers = deals.map((deal) => {
    const appId = dealSteamId(deal);
    const region = REGION_BY_CURRENCY[deal.currency];
    if (!appId || !region) return { deal, lookup: null };
    const ids = idsByRegion.get(region) ?? new Set<string>();
    ids.add(appId);
    idsByRegion.set(region, ids);
    return { deal, lookup: { appId, region } };
  });
  // Start all lookups together so each uses the same page deadline, including
  // any time Cloudflare queues a connection while waiting for response headers.
  const batches = new Map(
    await Promise.all(
      [...idsByRegion].map(
        async ([region, ids]) => [region, await client.steamPricesBatch([...ids], region)] as const,
      ),
    ),
  );
  const tally: Record<string, number> = {};
  const served: Served<D, Deal>[] = [];
  const quoteChanges: Expiring[] = [];
  let usedFallback = false;
  for (const { deal, lookup } of offers) {
    const batch = lookup && batches.get(lookup.region);
    if (!lookup || !batch) {
      served.push(deal);
      continue;
    }
    const remote = batch.ok ? batch.data.get(lookup.appId) : null;
    const [label, offer, until]: Verdict<D> = remote
      ? quote(deal, remote, lookup.region, salesOnly)
      : [batch.ok ? "not_found" : batch.reason, deal];
    if (offer === deal) usedFallback = true;
    tally[label] = (tally[label] ?? 0) + 1;
    if (offer !== null) served.push(offer);
    if (until) quoteChanges.push({ validUntil: until });
  }
  const outcome: DealsReadOutcome =
    idsByRegion.size === 0 ? "local_only" : usedFallback ? "upstream_fallback" : "upstream_success";
  const us = batches.get("us");
  return { deals: served, quoteChanges, tally, outcome, usPrices: us?.ok ? us.data : undefined };
}

function log(
  route: GdaDealsRoute | "/games/:slug" | null,
  requestId: string | undefined,
  slug: string | null,
  game: string[] | string | null,
  deals: Record<string, number>,
  event = "gda_read",
) {
  const id = safeRequestId(requestId);
  console.info({
    event,
    ...(route && { route }),
    ...(id && { request_id: id }),
    slug,
    game,
    deals,
  });
}

function historyQuote(quote: GdaSteamPrices | null | undefined, deals: readonly Deal[]) {
  if (!quote) return null;
  const entry = quote.prices[0];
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
        dealSteamId(deal) === quote.productId &&
        (entry.status === "no_price" || Date.parse(deal.observedAt) > checkedAt),
    )
  )
    return null;
  return { entry, checkedAt, changedAt };
}

async function readGamePriceBlock(
  client: GdaClient,
  appId: string,
  local: readonly Deal[],
  dealRead: ReturnType<typeof readDeals>,
  deadline: number,
): Promise<GamePriceBlock | null> {
  const single = client.steamPrices(appId, "us").then((quote) => (quote.ok ? quote.data : null));
  const batch = dealRead.then(({ usPrices }) => usPrices?.get(appId));
  // Start history on the first usable quote so a slow lookup can't spend its budget.
  const quotes = [single, batch];
  if (
    !historyQuote(await Promise.race(quotes), local) &&
    !(await Promise.all(quotes)).some((quote) => historyQuote(quote, local))
  )
    return null;
  const history = await client.steamUsHistory(appId, deadline - performance.now());
  if (!history.ok || performance.now() >= deadline) return null;
  const { deals } = await dealRead;
  const direct = historyQuote(await single, deals);
  const grouped = historyQuote(await batch, deals);
  const current = grouped && (!direct || grouped.checkedAt >= direct.checkedAt) ? grouped : direct;
  if (!current) return null;
  const { entry, changedAt } = current;
  const newest = history.data[0];
  if (
    newest?.status !== entry.status ||
    Date.parse(newest.observedAt) !== changedAt ||
    newest.price?.finalMinor !== entry.price?.finalMinor
  )
    return null;
  const input: GamePriceInput = {
    storeName: "Steam",
    price: {
      ...entry,
      price: entry.price && { ...entry.price, discountPercent: entry.price.discountPercent ?? 0 },
      lows: null,
      provenance: {
        store: "steam",
        storeUrl: `https://store.steampowered.com/app/${appId}/`,
      },
    },
    history: history.data,
  };
  return gamePriceBlock([input], Date.now());
}

/**
 * /deals: Steam offers priced by GDA where it can, minus ended and unpriced ones. `quoteChanges`
 * holds the times a quote will change the list that no shown offer carries. Never throws.
 */
export async function gdaDeals<D extends Deal>(
  client: GdaClient,
  deals: readonly D[],
  route: GdaDealsRoute | "sitemap",
  requestId?: string,
) {
  try {
    const read = await readDeals(client, deals, true);
    const { deals: served, quoteChanges, tally, outcome } = read;
    if (route === "sitemap") log(null, undefined, null, null, tally, "gda_sitemap_read");
    else log(route, requestId, null, null, tally);
    return { deals: served, outcome, quoteChanges: quoteChanges.length ? quoteChanges : undefined };
  } catch {
    return { deals: [...deals], outcome: "upstream_fallback" as const, quoteChanges: undefined };
  }
}

/**
 * Join current GDA sales to published, enabled store offers. Local prices never fill a shelf.
 * The jobs Worker checks stores more often than GDA does, so an older quote stands while the newer
 * store check shows the same price. A lower price in our own record drops GDA's low claim, never the
 * discount.
 */
export async function discoveryDealCards(
  client: Pick<GdaClient, "steamPricesBatch">,
  offers: readonly DiscoveryOffer[],
) {
  const games = new Map(
    offers.flatMap((offer) => {
      const app =
        offer.currency === "USD" &&
        offer.store.toLowerCase() === "steam" &&
        steamAppId(networkDestination(offer.href) ?? offer.href);
      return app ? [[app, offer] as const] : [];
    }),
  );
  if (!games.size) return [];
  const quotes = await client.steamPricesBatch([...games.keys()], "us");
  if (!quotes.ok) return [];
  const now = Date.now();
  const format = currencyFormat("USD");
  const seen = new Set<string>();
  const cards = [...games].flatMap(([productId, offer]) => {
    const entry = quotes.data.get(productId)?.prices[0];
    if (entry?.status !== "priced") return [];
    const { price } = entry;
    const checked = Date.parse(entry.checkedAt ?? "");
    if (
      seen.has(offer.slug) ||
      price.currency !== "USD" ||
      price.exponent !== 2 ||
      price.finalMinor >= price.initialMinor ||
      !Number.isFinite(checked) ||
      (checked < Date.parse(offer.observedAt) &&
        price.finalMinor !== Math.round(offer.amount * 100)) ||
      now >= Date.parse(offer.validUntil) ||
      checked > now ||
      now - checked >= GDA_QUOTE_TTL_MS
    )
      return [];
    seen.add(offer.slug);
    const low = gdaRecordedLow(entry);
    const since = low ? Date.parse(low.since) : Number.NaN;
    const recentLow =
      !!low?.sinceExact &&
      low.finalMinor === price.finalMinor &&
      (offer.historicalLowMinor ?? Infinity) >= price.finalMinor &&
      since <= checked &&
      now - since < 7 * 86_400_000;
    return [
      {
        slug: offer.slug,
        name: offer.game,
        coverUrl: offer.coverUrl,
        price: format.format(price.finalMinor / 100),
        regularPrice: format.format(price.initialMinor / 100),
        store: offer.store,
        free: price.finalMinor === 0,
        discount: (price.initialMinor - price.finalMinor) / price.initialMinor,
        recentLow,
      },
    ];
  });
  return cards.sort((a, b) => b.discount - a.discount);
}

/** /games/<slug>: GDA's game fields and Steam prices, joined on the IGDB id. Never throws. */
export async function gdaGamePage<G extends Game & { deals: readonly Deal[] }>(
  client: GdaClient,
  local: G,
  igdbId: number,
  slug: string,
  priceBlockAppId: number | null = null,
  requestId?: string,
  includeGlobalRank = false,
  asked: Omit<OfferSelection, "gameId"> | null = null,
): Promise<{
  game: Served<G, Game>;
  prices: GamePriceBlock | null;
  blended: GdaGlobalRank | null;
  offer: SelectedOffer | null;
  /** Game Data API's id for the game, once it names one. */
  gameId?: string;
}> {
  try {
    const deadline = performance.now() + GDA_READ_TIMEOUT_MS;
    const appId = String(priceBlockAppId);
    const lookup = client.gameByIgdbId(igdbId);
    const rank = includeGlobalRank
      ? lookup.then((result) =>
          result.ok ? client.gameGlobalRank(result.data.id, deadline - performance.now()) : null,
        )
      : null;
    const offer =
      asked &&
      lookup.then(async (result) => {
        if (!result.ok) return null;
        const gameId = result.data.id;
        const body = await client.gamePrices(gameId, asked.region, deadline - performance.now());
        return body.ok ? selectedOffer(body.data, { gameId, ...asked }) : null;
      });
    const dealRead = readDeals(client, local.deals);
    const [remote, ranked, { deals, tally }, prices, selected] = await Promise.all([
      lookup,
      rank,
      dealRead,
      /^[1-9][0-9]{0,9}$/.test(appId)
        ? readGamePriceBlock(client, appId, local.deals, dealRead, deadline)
        : null,
      offer,
    ]);
    log(
      "/games/:slug",
      requestId,
      slug,
      remote.ok ? compareGame(local, remote.data) : remote.reason,
      tally,
    );
    return {
      game: { ...(remote.ok ? gdaGameFields(local, remote.data) : local), deals },
      prices,
      blended: ranked?.ok ? ranked.data : null,
      offer: selected,
      ...(remote.ok && { gameId: remote.data.id }),
    };
  } catch {
    return { game: local, prices: null, blended: null, offer: null };
  }
}
