// Game price block for /games/<slug>, built from the Game Data API's published price contract
// (GET /v1/prices/{store}/{productId} and its /history). `saleEndsAt` and `subscriptions` are not
// in that contract yet (game-data-api#30, #31); they stay optional until it publishes them.

type GdaStatus = "priced" | "no_price" | "unavailable" | "stale";
type GdaMoney = Record<"exponent" | "initialMinor" | "finalMinor" | "discountPercent", number> & {
  currency: string;
};
type GdaLow = { finalMinor: number; since: string; sinceExact: boolean } | null;
/** One region of GET /v1/prices/{store}/{productId}. */
export interface GdaPrice {
  region: string;
  status: GdaStatus;
  price: GdaMoney | null;
  changedAt: string;
  checkedAt: string;
  lows: {
    currency: string;
    trackedSince: string;
    allTime: GdaLow;
    months12: GdaLow;
    months3: GdaLow;
  } | null;
  provenance: { store: string; storeUrl: string };
}
/** One entry of GET /v1/prices/{store}/{productId}/history `changes`. */
export interface GdaChange {
  observedAt: string;
  status: Exclude<GdaStatus, "stale">;
  price: Pick<GdaMoney, "currency" | "exponent" | "finalMinor"> | null;
}
export interface GamePriceInput {
  storeName: string;
  price: GdaPrice;
  history?: GdaChange[];
  saleEndsAt?: string | null;
  subscriptions?: string[];
}

const CHANGE_RECENT_MS = 72 * 3_600_000;
const SUBSCRIPTIONS: Record<string, string> = {
  GAME_PASS: "Xbox Game Pass",
  PS_PLUS_EXTRA: "PlayStation Plus Extra",
  EA_PLAY: "EA Play",
  UBISOFT_PLUS: "Ubisoft+",
};
const STATUS_TEXT: Record<GdaStatus, string> = {
  priced: "Not sold in this currency",
  no_price: "Listed without a price",
  unavailable: "Not sold in this region",
  stale: "Price not confirmed recently",
};
const relative = new Intl.RelativeTimeFormat("en", { numeric: "always" });
const money = (minor: number, currency: string, exponent: number) =>
  new Intl.NumberFormat("en", {
    style: "currency",
    currency,
    currencyDisplay: "code",
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent,
  }).format(minor / 10 ** exponent);

function endsIn(endsAt: string | null | undefined, now: number) {
  const hours = Math.ceil(((endsAt ? Date.parse(endsAt) : Number.NaN) - now) / 3_600_000);
  if (!(hours > 0)) return null;
  return hours < 48
    ? relative.format(hours, "hour")
    : relative.format(Math.floor(hours / 24), "day");
}

function bestLow(
  inputs: GamePriceInput[],
  window: "allTime" | "months3" | "months12",
  cur: string,
) {
  let best: { low: NonNullable<GdaLow>; store: string; exponent: number } | undefined;
  for (const { storeName, price } of inputs) {
    const low = price.lows?.currency === cur ? price.lows[window] : null;
    if (low && (!best || low.finalMinor < best.low.finalMinor))
      best = { low, store: storeName, exponent: price.price?.exponent ?? 2 };
  }
  return best
    ? {
        price: money(best.low.finalMinor, cur, best.exponent),
        store: best.store,
        since: best.low.since.slice(0, 10),
        sinceExact: best.low.sinceExact,
      }
    : null;
}

/** A step line of one store's recorded prices, oldest to now, as an SVG path in a 300×80 box. */
function chart(input: GamePriceInput, currency: string, now: number) {
  const points = (input.history ?? [])
    .flatMap((c) =>
      c.price?.currency === currency
        ? [{ at: Date.parse(c.observedAt), minor: c.price.finalMinor }]
        : [],
    )
    .sort((a, b) => a.at - b.at);
  const start = points[0]?.at;
  if (start === undefined || points.length < 2) return null;
  const [lo, hi] = [
    Math.min(...points.map((p) => p.minor)),
    Math.max(...points.map((p) => p.minor)),
  ];
  const x = (at: number) =>
    (((Math.min(at, now) - start) / Math.max(now - start, 1)) * 300).toFixed(1);
  const y = (minor: number) => (hi === lo ? 40 : 4 + ((hi - minor) / (hi - lo)) * 72).toFixed(1);
  const exponent = input.price.price?.exponent ?? 2;
  return {
    path: `${points.map((p, i) => `${i ? `H${x(p.at)}V` : "M0 "}${y(p.minor)}`).join("")}H300`,
    store: input.storeName,
    from: new Date(start).toISOString().slice(0, 10),
    low: money(lo, currency, exponent),
    high: money(hi, currency, exponent),
    changes: points.length,
  };
}

export type GamePriceBlock = NonNullable<ReturnType<typeof gamePriceBlock>>;

/** Builds the block for one region's offers; null when no store prices the game. */
export function gamePriceBlock(inputs: GamePriceInput[], now: number) {
  const listed = inputs.filter(({ price }) => price.status !== "unavailable");
  const priced = listed
    .filter(({ price }) => price.status === "priced" && price.price)
    .sort((a, b) => (a.price.price?.finalMinor ?? 0) - (b.price.price?.finalMinor ?? 0));
  const cheapest = priced[0];
  const currency = cheapest?.price.price?.currency;
  if (!cheapest || !currency) return null;
  const inCurrency = priced.filter(({ price }) => price.price?.currency === currency);
  const offers = listed.map(({ storeName, price, saleEndsAt }) => {
    const current =
      price.status === "priced" && price.price?.currency === currency ? price.price : null;
    const changedAt = Date.parse(price.changedAt);
    const firstSeen = price.lows ? Date.parse(price.lows.trackedSince) : changedAt;
    const onSale = (current?.discountPercent ?? 0) > 0;
    return {
      store: storeName,
      href: price.provenance.storeUrl,
      price: current && money(current.finalMinor, currency, current.exponent),
      amount: current && current.finalMinor / 10 ** current.exponent,
      regular: current && onSale ? money(current.initialMinor, currency, current.exponent) : null,
      discountPercent: current?.discountPercent ?? 0,
      statusText: current ? null : STATUS_TEXT[price.status],
      changedRecently:
        current !== null && changedAt > firstSeen && now - changedAt <= CHANGE_RECENT_MS,
      endsAt: onSale ? (saleEndsAt ?? null) : null,
      endsIn: onSale ? endsIn(saleEndsAt, now) : null,
    };
  });
  return {
    region: cheapest.price.region,
    currency,
    offers,
    lows: {
      allTime: bestLow(inCurrency, "allTime", currency),
      months12: bestLow(inCurrency, "months12", currency),
      months3: bestLow(inCurrency, "months3", currency),
    },
    chart: chart(cheapest, currency, now),
    subscriptions: [...new Set(inputs.flatMap((input) => input.subscriptions ?? []))]
      .flatMap((code) => SUBSCRIPTIONS[code] ?? [])
      .sort(),
  };
}

/** Store offers for a catalog game. GDA-CONSUME reads the Game Data API here; none until then. */
export async function loadGamePriceInputs(_slug: string): Promise<GamePriceInput[]> {
  return [];
}

/** Priced offers for the page's schema.org VideoGame. */
export function priceBlockOffers(block: GamePriceBlock | null) {
  if (!block) return [];
  return block.offers.flatMap(({ store, amount, href, endsAt }) =>
    amount === null ? [] : [{ store, amount, currency: block.currency, href, validUntil: endsAt }],
  );
}
