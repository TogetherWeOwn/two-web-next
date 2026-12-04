// Game price block for /games/<slug>, built from the Game Data API's published price contract
// (GET /v1/prices/{store}/{productId} and its /history). `saleEndsAt` and `subscriptions` are not
// in that contract yet (game-data-api#30, #31); they stay optional until it publishes them.

type GdaStatus = "priced" | "no_price" | "unavailable" | "stale";
type GdaMoney = Record<"exponent" | "initialMinor" | "finalMinor" | "discountPercent", number> & {
  currency: string;
};
type GdaLow = { finalMinor: number; since: string; sinceExact: boolean } | null;
type LowWindow = "allTime" | "months3" | "months12";
/** One region of GET /v1/prices/{store}/{productId}. */
export interface GdaPrice {
  region: string;
  status: GdaStatus;
  price: GdaMoney | null;
  lows: (Record<LowWindow, GdaLow> & { currency: string }) | null;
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
const STATUS_TEXT: Record<string, string> = {
  no_price: "Listed without a price",
  stale: "Price not confirmed recently",
  expired: "Sale ended; price not confirmed yet",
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
const day = (iso: string | number) => new Date(iso).toISOString().slice(0, 10);

function endsIn(endsMs: number, now: number) {
  const hours = Math.ceil((endsMs - now) / 3_600_000);
  if (!(hours > 0)) return null;
  return hours < 48
    ? relative.format(hours, "hour")
    : relative.format(Math.floor(hours / 24), "day");
}

/** True when the two newest recorded states differ in price and the newest is under 72 h old. */
function recentChange(history: GdaChange[] = [], now: number) {
  const [last, prev] = [...history].sort((a, b) => b.observedAt.localeCompare(a.observedAt));
  const age = last ? now - Date.parse(last.observedAt) : -1;
  const key = (c: GdaChange) => `${c.status}:${c.price?.currency}:${c.price?.finalMinor}`;
  return !!prev && !!last && age >= 0 && age <= CHANGE_RECENT_MS && key(last) !== key(prev);
}

function bestLow(inputs: GamePriceInput[], window: LowWindow, cur: string, exponent: number) {
  let best: { low: NonNullable<GdaLow>; store: string } | undefined;
  for (const { storeName, price } of inputs) {
    const low = price.lows?.currency === cur ? price.lows[window] : null;
    if (low && (!best || low.finalMinor < best.low.finalMinor)) best = { low, store: storeName };
  }
  return best
    ? {
        price: money(best.low.finalMinor, cur, exponent),
        store: best.store,
        since: day(best.low.since),
        sinceExact: best.low.sinceExact,
      }
    : null;
}

/** One store's recorded prices as an SVG step path (300×80) with gaps where it had no price. */
function chart(input: GamePriceInput, currency: string, exponent: number, now: number) {
  const points = (input.history ?? [])
    .map((c) => ({
      at: Date.parse(c.observedAt),
      minor:
        c.status === "priced" && c.price?.currency === currency && c.price.exponent === exponent
          ? c.price.finalMinor
          : null,
    }))
    .sort((a, b) => a.at - b.at)
    .slice(-GDA_HISTORY_LIMIT); // The SVG and its caption use the same observations.
  const minors = points.flatMap((p) => (p.minor === null ? [] : [p.minor]));
  const start = points[0]?.at;
  if (start === undefined || !minors.length) return null;
  const [lo, hi] = [Math.min(...minors), Math.max(...minors)];
  const x = (at: number) =>
    (((Math.min(at, now) - start) / Math.max(now - start, 1)) * 300).toFixed(1);
  const y = (minor: number) => (hi === lo ? 40 : 4 + ((hi - minor) / (hi - lo)) * 72).toFixed(1);
  let path = "";
  points.forEach((p, i) => {
    const prev = points[i - 1]?.minor ?? null;
    if (prev !== null) path += `H${x(p.at)}`;
    if (p.minor !== null) path += prev === null ? `M${x(p.at)} ${y(p.minor)}` : `V${y(p.minor)}`;
  });
  const steps = points.map(
    (p) =>
      `${p.minor === null ? "no price" : money(p.minor, currency, exponent)} from ${day(p.at)}`,
  );
  return {
    path: points.at(-1)?.minor === null ? path : `${path}H300`,
    store: input.storeName,
    steps: steps.join("; "),
  };
}

export type GamePriceBlock = NonNullable<ReturnType<typeof gamePriceBlock>>;

/** Builds the block for one region's offers; null when no store prices the game. */
export function gamePriceBlock(inputs: GamePriceInput[], now: number) {
  const listed = inputs.filter(({ price }) => price.status !== "unavailable");
  const offers = listed.map(({ storeName, price, saleEndsAt, history }) => {
    const endsMs = Date.parse(saleEndsAt ?? "");
    const ended = endsMs <= now;
    const sale = (price.price?.discountPercent ?? 0) > 0;
    const current = price.status === "priced" && !(sale && ended) ? price.price : null;
    const fmt = (minor: number) =>
      current ? money(minor, current.currency, current.exponent) : null;
    return {
      store: storeName,
      href: price.provenance.storeUrl,
      currency: current?.currency ?? null,
      exponent: current?.exponent ?? 2,
      minor: current?.finalMinor ?? null,
      price: current && fmt(current.finalMinor),
      amount: current && current.finalMinor / 10 ** current.exponent,
      regular: current && sale ? fmt(current.initialMinor) : null,
      discountPercent: current?.discountPercent ?? 0,
      statusText: current
        ? null
        : (STATUS_TEXT[sale && ended ? "expired" : price.status] ?? STATUS_TEXT.stale),
      changedRecently: current !== null && recentChange(history, now),
      endsAt: current && sale && Number.isFinite(endsMs) ? new Date(endsMs).toISOString() : null,
      endsIn: current && sale ? endsIn(endsMs, now) : null,
    };
  });
  // Lows and the chart use the currency most stores price in; amounts never compare across currencies.
  const counts = new Map<string, number>();
  for (const { currency: c } of offers) if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
  const currency = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  const main = offers
    .map((offer, i) => ({ offer, input: listed[i] }))
    .filter(({ offer }) => offer.currency === currency)
    .sort((a, b) => (a.offer.minor ?? 0) - (b.offer.minor ?? 0))[0];
  // A fresh no-price listing can still chart its earlier recorded prices.
  const source =
    main?.input ??
    listed.find(({ price, history }) => price.status === "no_price" && history?.length);
  if (!source) return null;
  const chartMoney =
    source.price.price ?? source.history?.find(({ price }) => price !== null)?.price;
  const historyChart = chartMoney
    ? chart(source, chartMoney.currency, chartMoney.exponent, now)
    : null;
  if (!currency && !historyChart) return null;
  const low = (window: LowWindow) =>
    currency && main ? bestLow(listed, window, currency, main.offer.exponent) : null;
  return {
    region: source.price.region,
    offers,
    lows: {
      allTime: low("allTime"),
      months12: low("months12"),
      months3: low("months3"),
    },
    chart: historyChart,
    subscriptions: [...new Set(inputs.flatMap((input) => input.subscriptions ?? []))]
      .flatMap((code) => SUBSCRIPTIONS[code] ?? [])
      .sort(),
  };
}

/** Priced offers for the page's schema.org VideoGame. */
export function priceBlockOffers(block: GamePriceBlock | null) {
  return (block?.offers ?? []).flatMap(({ store, amount, currency, href, endsAt }) =>
    amount === null || !currency ? [] : [{ store, amount, currency, href, validUntil: endsAt }],
  );
}
import { GDA_HISTORY_LIMIT } from "./gda";
