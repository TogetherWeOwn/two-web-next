import { safeRequestId } from "../http/request-log";
import type { DealsReadOutcome } from "../http/request-observation";
import { networkDestination } from "./affiliate";
import type { CatalogDeal } from "./catalog";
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
import {
  dealSteamId,
  type OfferSelection,
  type SelectedOffer,
  selectedOffer,
} from "./offer-selection";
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
  | "percentOff";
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

function quote<D extends Deal>(
  deal: D,
  remote: GdaSteamPrices,
  region: GdaRegion,
  salesOnly: boolean,
): [string, Served<D, Deal> | null] {
  const parity = compareSteamPrice(deal, remote, region)[0] ?? "match";
  const entry = remote.prices[0];
  // A named offer with no current price is off /deals. GDA never prices a free game, so
  // `no_price` says nothing about a stored zero.
  if (salesOnly && entry && entry.status !== "priced" && parity !== "free_no_price")
    return [parity, null];
  if (entry?.status !== "priced" || entry.price.currency !== deal.currency) return [parity, deal];
  const { exponent, initialMinor, finalMinor } = entry.price;
  const format = currencyFormat(deal.currency);
  if (exponent !== format.resolvedOptions().maximumFractionDigits) return ["exponent", deal];
  const checked = Date.parse(entry.checkedAt ?? "");
  const until = Date.parse(deal.validUntil);
  const now = Date.now();
  const valid = checked >= Date.parse(deal.observedAt) && checked < until && checked <= now;
  if (!valid) return ["checkedAt", deal];
  const expires = Math.min(until, checked + GDA_QUOTE_TTL_MS);
  if (expires <= now) return ["expired", deal];
  if (salesOnly && finalMinor > 0 && finalMinor >= initialMinor) return ["ended", null];
  const amount = finalMinor / 10 ** exponent;
  const same = Math.round(deal.amount * 10 ** exponent) === finalMinor;
  const { historicalLow, isHistoricalLow } = same ? deal : NO_LOW_CLAIM;
  const observedAt = new Date(checked).toISOString();
  const validUntil = new Date(expires).toISOString();
  const percentOff =
    finalMinor > 0
      ? Math.min(99, Math.round(((initialMinor - finalMinor) * 100) / initialMinor))
      : 0;
  const sale = percentOff > 0 && initialMinor > finalMinor;
  const regularPrice = sale ? format.format(initialMinor / 10 ** exponent) : null;
  const claims = {
    historicalLow,
    isHistoricalLow,
    observedAt,
    validUntil,
    regularPrice,
    percentOff: sale ? percentOff : null,
  };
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
  let usedFallback = false;
  for (const { deal, lookup } of offers) {
    const batch = lookup && batches.get(lookup.region);
    if (!lookup || !batch) {
      served.push(deal);
      continue;
    }
    const remote = batch.ok ? batch.data.get(lookup.appId) : null;
    const [label, offer] = remote
      ? quote(deal, remote, lookup.region, salesOnly)
      : [batch.ok ? "not_found" : batch.reason, deal];
    if (offer === deal) usedFallback = true;
    tally[label] = (tally[label] ?? 0) + 1;
    if (offer !== null) served.push(offer);
  }
  const stable = [...batches.values()].every((batch) => batch.ok || batch.reason === "not_found");
  const outcome: DealsReadOutcome =
    idsByRegion.size === 0 ? "local_only" : usedFallback ? "upstream_fallback" : "upstream_success";
  return { deals: served, tally, outcome, stable };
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

const GDA_GLOBAL_RANK_TTL_MS = 3 * 3_600_000;

async function readGamePriceBlock(
  client: GdaClient,
  appId: string,
  deals: readonly Deal[],
  deadline: number,
): Promise<{ block: GamePriceBlock | null; stable: boolean; expiresAtMs: number | null }> {
  const quote = await client.steamPrices(appId, "us");
  if (!quote.ok) {
    return { block: null, stable: quote.reason === "not_found", expiresAtMs: null };
  }
  const entry = quote.data.prices[0];
  if (
    (entry?.status !== "priced" && entry?.status !== "no_price") ||
    (entry.price && (entry.price.currency !== "USD" || entry.price.exponent !== 2))
  ) {
    return { block: null, stable: true, expiresAtMs: null };
  }
  const changedAt = Date.parse(entry.changedAt ?? "");
  const checkedAt = Date.parse(entry.checkedAt ?? "");
  const age = Date.now() - checkedAt;
  if (!(changedAt <= checkedAt && age >= 0 && age <= GDA_QUOTE_TTL_MS)) {
    return { block: null, stable: true, expiresAtMs: null };
  }
  if (
    deals.some(
      (deal) =>
        deal.currency === "USD" &&
        dealSteamId(deal) === appId &&
        (entry.status === "no_price" || Date.parse(deal.observedAt) > checkedAt),
    )
  ) {
    return { block: null, stable: true, expiresAtMs: checkedAt + GDA_QUOTE_TTL_MS };
  }
  const history = await client.steamUsHistory(appId, deadline - performance.now());
  if (!history.ok || performance.now() >= deadline) {
    return {
      block: null,
      stable: !history.ok && history.reason === "not_found" && performance.now() < deadline,
      expiresAtMs: null,
    };
  }
  const newest = history.data[0];
  if (
    newest?.status !== entry.status ||
    Date.parse(newest.observedAt) !== changedAt ||
    newest.price?.finalMinor !== entry.price?.finalMinor
  ) {
    return { block: null, stable: true, expiresAtMs: checkedAt + GDA_QUOTE_TTL_MS };
  }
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
  return {
    block: gamePriceBlock([input], Date.now()),
    stable: true,
    expiresAtMs: checkedAt + GDA_QUOTE_TTL_MS,
  };
}

/** /deals: Steam offers priced by GDA where it can, minus ended and unpriced ones. Never throws. */
export async function gdaDeals<D extends Deal>(
  client: GdaClient,
  deals: readonly D[],
  route: GdaDealsRoute | "sitemap",
  requestId?: string,
) {
  try {
    const { deals: served, tally, outcome } = await readDeals(client, deals, true);
    if (route === "sitemap") log(null, undefined, null, null, tally, "gda_sitemap_read");
    else log(route, requestId, null, null, tally);
    return { deals: served, outcome };
  } catch {
    return { deals: [...deals], outcome: "upstream_fallback" as const };
  }
}

/** Join current GDA sales to published, enabled store offers. Local prices never fill a shelf. */
export async function discoveryDealCards(
  client: Pick<GdaClient, "steamPricesBatch">,
  offers: readonly CatalogDeal[],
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
      checked < Date.parse(offer.observedAt) ||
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

export type GdaGamePageResult<G extends Game & { deals: readonly Deal[] }> = {
  game: Served<G, Game>;
  prices: GamePriceBlock | null;
  blended: GdaGlobalRank | null;
  offer: SelectedOffer | null;
  /** Game Data API's id for the game, once it names one. */
  gameId?: string;
};

export type GdaGamePageMeta = {
  cacheable: boolean;
  minExpiryMs: number | null;
};

function earliestMs(values: readonly (number | null | undefined)[]): number | null {
  let min = Number.POSITIVE_INFINITY;
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value < min) min = value;
  }
  return Number.isFinite(min) ? min : null;
}

export async function gdaGamePageWithMeta<G extends Game & { deals: readonly Deal[] }>(
  client: GdaClient,
  local: G,
  igdbId: number,
  slug: string,
  priceBlockAppId: number | null = null,
  requestId?: string,
  includeGlobalRank = false,
  asked: Omit<OfferSelection, "gameId"> | null = null,
): Promise<{ result: GdaGamePageResult<G>; meta: GdaGamePageMeta }> {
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
        if (!result.ok) {
          return { selected: null, stable: result.reason === "not_found", expiresAtMs: null };
        }
        const gameId = result.data.id;
        const body = await client.gamePrices(gameId, asked.region, deadline - performance.now());
        if (!body.ok) {
          return { selected: null, stable: body.reason === "not_found", expiresAtMs: null };
        }
        const selected = selectedOffer(body.data, { gameId, ...asked });
        const checkedAt =
          selected &&
          (selected.state === "priced" || selected.state === "free") &&
          selected.checkedAt
            ? Date.parse(selected.checkedAt)
            : Number.NaN;
        return {
          selected,
          stable: true,
          expiresAtMs: Number.isFinite(checkedAt) ? checkedAt + GDA_QUOTE_TTL_MS : null,
        };
      });
    const [remote, ranked, dealsRead, priceRead, offerRead] = await Promise.all([
      lookup,
      rank,
      readDeals(client, local.deals),
      /^[1-9][0-9]{0,9}$/.test(appId)
        ? readGamePriceBlock(client, appId, local.deals, deadline)
        : null,
      offer,
    ]);
    const { deals, tally } = dealsRead;
    const prices = priceRead?.block ?? null;
    const blended = ranked?.ok ? ranked.data : null;
    const selected = offerRead?.selected ?? null;
    log(
      "/games/:slug",
      requestId,
      slug,
      remote.ok ? compareGame(local, remote.data) : remote.reason,
      tally,
    );
    const remoteStable = remote.ok || remote.reason === "not_found";
    const rankStable =
      !includeGlobalRank ||
      !remote.ok ||
      (ranked !== null && (ranked.ok || ranked.reason === "not_found"));
    const cacheable =
      remoteStable &&
      rankStable &&
      dealsRead.stable &&
      (!priceRead || priceRead.stable) &&
      (!offerRead || offerRead.stable);
    const minExpiryMs = earliestMs([
      ...deals.map((deal) => Date.parse(deal.validUntil)),
      priceRead?.expiresAtMs,
      ...(prices?.offers ?? []).map((item) => (item.endsAt ? Date.parse(item.endsAt) : null)),
      blended ? Date.parse(blended.observedAt) + GDA_GLOBAL_RANK_TTL_MS : null,
      offerRead?.expiresAtMs,
    ]);
    return {
      result: {
        game: { ...(remote.ok ? gdaGameFields(local, remote.data) : local), deals },
        prices,
        blended,
        offer: selected,
        ...(remote.ok && { gameId: remote.data.id }),
      },
      meta: { cacheable, minExpiryMs },
    };
  } catch {
    return {
      result: { game: local, prices: null, blended: null, offer: null },
      meta: { cacheable: false, minExpiryMs: null },
    };
  }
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
): Promise<GdaGamePageResult<G>> {
  const { result } = await gdaGamePageWithMeta(
    client,
    local,
    igdbId,
    slug,
    priceBlockAppId,
    requestId,
    includeGlobalRank,
    asked,
  );
  return result;
}
