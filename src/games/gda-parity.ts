import type { GdaGame, GdaRegion, GdaSteamPrices } from "./gda";

// Parity labels between TWO web's catalog and the Game Data API, logged by the
// read path in `gda-read.ts`. Games join on the IGDB id because the two slug
// sets are independent. Labels name fields only, never upstream values.

type LocalGame = {
  name: string;
  genres: string[];
  platforms: string[];
  releaseDate: string | null;
};

export const REGION_BY_CURRENCY: Record<string, GdaRegion> = {
  USD: "us",
  GBP: "gb",
  EUR: "de",
  JPY: "jp",
  BRL: "br",
  CAD: "ca",
};

const sorted = (values: readonly string[] | undefined) => [...(values ?? [])].sort();

export function steamAppId(href: string): string | null {
  const url = URL.parse(href);
  if (url?.hostname !== "store.steampowered.com") return null;
  return /^\/app\/([1-9][0-9]{0,9})(?:\/|$)/.exec(url.pathname)?.[1] ?? null;
}

/** Names of the fields that differ. */
export function compareGame(local: LocalGame, remote: GdaGame): string[] {
  const meta = remote.display?.metadata;
  const release = meta?.first_release_date;
  const date = typeof release === "number" ? new Date(release * 1000).toISOString() : null;
  const pairs: [string, unknown, unknown][] = [
    ["name", local.name, remote.display?.name ?? null],
    ["genres", sorted(local.genres), sorted(meta?.genres)],
    ["platforms", sorted(local.platforms), sorted(meta?.platforms)],
    ["releaseDate", local.releaseDate, date?.slice(0, 10) ?? null],
  ];
  return pairs.filter(([, a, b]) => JSON.stringify(a) !== JSON.stringify(b)).map(([f]) => f);
}

/** Names of the fields that differ. */
export function compareSteamPrice(
  local: { currency: string; amount: number },
  remote: GdaSteamPrices,
  region: GdaRegion,
): string[] {
  const entry = remote.prices.find((price) => price.region === region);
  // TWO web records free Steam games at zero; GDA's batch feed has no price for them.
  // A distinct label keeps that known gap countable without hiding a 100%-off offer.
  if (local.amount === 0 && entry?.status === "no_price") return ["free_no_price"];
  if (entry?.status !== "priced" || !entry.price) return ["status"];
  const { currency, exponent, finalMinor } = entry.price;
  if (currency !== local.currency) return ["currency"];
  return Math.round(local.amount * 10 ** exponent) === finalMinor ? [] : ["finalMinor"];
}
