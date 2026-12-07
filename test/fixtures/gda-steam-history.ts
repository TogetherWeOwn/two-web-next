export const APP_ID = 1145360;
export const CHANGED = "2026-12-02T18:00:00.000Z";
export const CHECKED = "2026-12-03T00:00:00.000Z";

const provenance = {
  store: "steam",
  storeUrl: `https://store.steampowered.com/app/${APP_ID}/`,
  route: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  sourceRef: `steam:${APP_ID}`,
};
const amount = {
  currency: "USD",
  exponent: 2,
  initialMinor: 2499,
  finalMinor: 1249,
  discountPercent: 50,
};

export const latest = {
  status: "priced",
  price: amount,
  changedAt: CHANGED,
  checkedAt: CHECKED,
  fetched_at: CHANGED,
  checked_ago_seconds: 0,
  lows: null,
  provenance: { ...provenance, fetchedAt: CHANGED },
};

export const change = (observedAt: string, finalMinor: number | null = 1249) => ({
  observedAt,
  fetched_at: observedAt,
  checked_ago_seconds: (Date.parse(CHECKED) - Date.parse(observedAt)) / 1000,
  status: finalMinor === null ? "no_price" : "priced",
  price: finalMinor === null ? null : { ...amount, finalMinor },
  provenance: { ...provenance, fetchedAt: observedAt },
});

export const history = {
  store: "steam",
  productId: String(APP_ID),
  region: "us",
  changes: [
    change(CHANGED),
    change("2026-12-01T00:00:00.000Z", null),
    change("2026-11-29T00:00:00.000Z", 0),
    ...[28, 27, 26, 25, 24].map((day) => change(`2026-11-${day}T00:00:00.000Z`, 2000 + day)),
  ],
  next: Date.parse("2026-11-24T00:00:00.000Z"),
};
