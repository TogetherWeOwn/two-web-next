import type { GdaClient, GdaGame, GdaRegion, GdaSteamPrices } from "./gda";

// Shadow parity between TWO web's catalog reads and the Game Data API, gathered
// before /games/<slug> and /deals switch reads. Runs only behind `gdaClient`'s
// flag, off the response path, joined on the IGDB id (the two slug sets are
// independent). Logs mismatched field names only, never upstream values.
// Community counts stay in TWO web, uncompared.

type LocalDeal = { store: string; href: string; currency: string; amount: number };
type LocalGame = {
  igdbId: number;
  name: string;
  genres: string[];
  platforms: string[];
  releaseDate: string | null;
};

const REGION_BY_CURRENCY: Record<string, GdaRegion> = {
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
  local: Pick<LocalDeal, "currency" | "amount">,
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

async function priceParity(client: GdaClient, deal: LocalDeal | undefined) {
  const appId = deal && steamAppId(deal.href);
  const region = deal && REGION_BY_CURRENCY[deal.currency];
  if (!deal || !appId || !region) return null;
  const result = await client.steamPrices(appId, region);
  return result.ok
    ? { appId, mismatches: compareSteamPrice(deal, result.data, region) }
    : { appId, failure: result.reason };
}

const isSteam = (deal: LocalDeal) =>
  deal.store.toLowerCase() === "steam" && steamAppId(deal.href) !== null;

/** Compares one sampled Steam offer, plus the game's fields on /games/<slug>. */
export async function shadowParity(
  client: GdaClient,
  deals: readonly LocalDeal[],
  game?: LocalGame & { slug: string },
) {
  const steam = deals.filter(isSteam);
  const [remote, price] = await Promise.all([
    game && client.gameByIgdbId(game.igdbId),
    priceParity(client, steam[Math.floor(Math.random() * steam.length)]),
  ]);
  const report = {
    event: "gda_parity",
    slug: game?.slug ?? null,
    game: !game || !remote ? null : remote.ok ? compareGame(game, remote.data) : remote.reason,
    price,
  };
  console.info(report);
  return report;
}
