import { type SQL, sql } from "drizzle-orm";
import { escapeLikeTerm } from "../islands/contracts-calendar";
import { freshSteamReviews } from "./worldwide-popularity";
import { type SubscriptionService, subscriptionService } from "./subscription-services";

export const GAMES_FILTER_SORTS = ["critic", "soonest", "price"] as const;
export const GAMES_FILTER_AGES = ["3", "7", "12", "16", "18"] as const;
export const GAMES_FILTER_LIST_LIMIT = 8;
export const GAMES_TTB_HOURS = { min: 1, max: 500 } as const;
export const GAMES_TITLE_QUERY_MAX = 80;

export type GamesFilters = {
  q?: string;
  priceMinCents?: number;
  priceMaxCents?: number;
  historicalLow?: boolean;
  releasedFrom?: number;
  releasedTo?: number;
  when?: "new" | "upcoming";
  preorder?: boolean;
  platform?: string[];
  genre?: string[];
  tag?: string[];
  age?: number;
  critic?: number;
  ttbHours?: number;
  reviewBand?: number;
  subscription?: SubscriptionService[];
  // Reserved: Steam Deck status needs the Steam store data slice.
  deck?: never;
};

type PresetSort = "popular" | "release" | (typeof GAMES_FILTER_SORTS)[number];
type Preset = { sort: PresetSort; filters: GamesFilters; deals?: true };

export const GAMES_PRESETS = {
  popular: { sort: "popular", filters: {} },
  new: { sort: "release", filters: { when: "new" } },
  upcoming: { sort: "soonest", filters: { when: "upcoming" } },
  preorders: { sort: "soonest", filters: { preorder: true }, deals: true },
  "under-5": { sort: "price", filters: { priceMaxCents: 499 }, deals: true },
  "under-10": { sort: "price", filters: { priceMaxCents: 999 }, deals: true },
  free: { sort: "popular", filters: { priceMaxCents: 0 }, deals: true },
  acclaimed: { sort: "critic", filters: { critic: 85 } },
} satisfies Record<string, Preset>;
export type GamesPreset = keyof typeof GAMES_PRESETS;

const int = (min: number, max: number) => (value: string) => {
  const n = /^(0|[1-9][0-9]{0,3})$/.test(value) ? Number(value) : Number.NaN;
  return n >= min && n <= max ? n : undefined;
};
const yes = (value: string) => (value === "1" ? true : undefined);
// Catalog labels are stored verbatim (for example "Xbox Series X|S"); values stay bound parameters.
export function isGamesFilterLabel(value: unknown): value is string {
  return typeof value === "string" && value === value.trim() && /^[^\p{C}]{1,80}$/u.test(value);
}
const label = (value: string) => (isGamesFilterLabel(value) ? value : undefined);
const titleQuery = (value: string) =>
  value.length > 0 &&
  value.length <= GAMES_TITLE_QUERY_MAX &&
  value === value.trim() &&
  !/\p{Cc}/u.test(value)
    ? value
    : undefined;
const ages = (value: string) =>
  GAMES_FILTER_AGES.some((age) => age === value) ? Number(value) : undefined;
const when = (value: string) => (value === "new" || value === "upcoming" ? value : undefined);

/** Reads HTML number-input syntax as exact USD cents within the $0–$1000 range. */
export function parseGamesPriceInput(value: string): number | undefined {
  const match = /^(\d*)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(value);
  if (!match) return undefined;
  const [, whole = "", fraction = "", exponent = "0"] = match;
  if (!whole && !fraction) return undefined;
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return 0;
  const significant = digits.replace(/^(\d*[1-9])0*$/, "$1");
  // Shift the decimal point in base ten so a fractional cent can never round into range.
  const zeros = Number(exponent) - fraction.length + (digits.length - significant.length) + 2;
  if (zeros < 0 || significant.length + zeros > 6) return undefined;
  const cents = Number(significant) * 10 ** zeros;
  return cents <= 100_000 ? cents : undefined;
}

export const formatGamesPrice = (cents: number | undefined) =>
  cents === undefined ? "" : String(cents / 100);

const dollars = (value: string) => {
  const cents = parseGamesPriceInput(value);
  return value === formatGamesPrice(cents) ? cents : undefined;
};

// URL name, filter key, parser; list params repeat, deals params need live prices.
const PARAMS = [
  ["q", "q", titleQuery, false, false],
  ["price_min", "priceMinCents", dollars, false, true],
  ["price_max", "priceMaxCents", dollars, false, true],
  ["low", "historicalLow", yes, false, true],
  ["from", "releasedFrom", int(1970, 2100), false, false],
  ["to", "releasedTo", int(1970, 2100), false, false],
  ["when", "when", when, false, false],
  ["preorder", "preorder", yes, false, true],
  ["platform", "platform", label, true, false],
  ["genre", "genre", label, true, false],
  ["tag", "tag", label, true, false],
  ["age", "age", ages, false, false],
  ["critic", "critic", int(1, 100), false, false],
  ["ttb", "ttbHours", int(GAMES_TTB_HOURS.min, GAMES_TTB_HOURS.max), false, false],
  ["review_min", "reviewBand", int(0, 100), false, false],
  ["subscription", "subscription", subscriptionService, true, false],
] as const;

export type GamesQuery = { preset?: GamesPreset; filters: GamesFilters; params: string[][] };

/** Parses preset and filter params; returns null for any value it cannot canonicalise. */
export function parseGamesQuery(search: URLSearchParams, deals: boolean): GamesQuery | null {
  const params: string[][] = [];
  const [preset, ...extra] = search.getAll("preset") as GamesPreset[];
  if (extra.length || (preset !== undefined && !Object.hasOwn(GAMES_PRESETS, preset))) return null;
  if (preset && !deals && (GAMES_PRESETS[preset] as Preset).deals) return null;
  if (preset) params.push(["preset", preset]);
  const explicit: Record<string, unknown> = {};
  for (const [name, key, parse, list, needsDeals] of PARAMS) {
    const raw = search.getAll(name);
    if (!raw.length) continue;
    if ((needsDeals && !deals) || raw.length > (list ? GAMES_FILTER_LIST_LIMIT : 1)) return null;
    const values = [...new Set(raw)].sort();
    const parsed = values.map((value) => parse(value));
    if (parsed.includes(undefined)) return null;
    explicit[key] = list ? parsed : parsed[0];
    for (const value of values) params.push([name, value]);
  }
  const filters: GamesFilters = { ...(preset ? GAMES_PRESETS[preset].filters : {}), ...explicit };
  const { priceMinCents = 0, priceMaxCents, releasedFrom = 0, releasedTo } = filters;
  if (
    (priceMaxCents !== undefined && priceMinCents > priceMaxCents) ||
    (releasedTo !== undefined && releasedFrom > releasedTo)
  ) {
    return null;
  }
  return { preset, filters, params };
}

// Minimum ages for the PEGI and ESRB labels IGDB returns; PEGI may also use bare ages.
const RATING_AGES = sql.raw(`(VALUES ('PEGI','Three',3),('PEGI','Seven',7),('PEGI','Twelve',12),
  ('PEGI','Sixteen',16),('PEGI','Eighteen',18),('ESRB','EC',3),('ESRB','E',3),('ESRB','E10',10),
  ('ESRB','E10+',10),('ESRB','T',13),('ESRB','M',17),('ESRB','AO',18)) AS a(org, rating, age)`);

const textArray = (values: readonly string[]) =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

/** SQL predicates over the catalog game fields. */
export function gamesFilterSql(filters: GamesFilters): SQL[] {
  const where: SQL[] = [];
  const { releasedFrom, releasedTo } = filters;
  if (filters.q) where.push(sql`game.name ILIKE ${`%${escapeLikeTerm(filters.q)}%`}`);
  if (releasedFrom !== undefined)
    where.push(sql`game.release_date >= make_date(${releasedFrom}, 1, 1)`);
  if (releasedTo !== undefined)
    where.push(sql`game.release_date < make_date(${releasedTo + 1}, 1, 1)`);
  if (filters.when === "new") {
    where.push(sql`game.release_date BETWEEN current_date - 90 AND current_date`);
  }
  if (filters.when === "upcoming" || filters.preorder)
    where.push(sql`game.release_date > current_date`);
  if (filters.platform) where.push(sql`game.platforms && ${textArray(filters.platform)}`);
  if (filters.genre) where.push(sql`game.genres && ${textArray(filters.genre)}`);
  if (filters.tag)
    where.push(sql`jsonb_exists_any(game.details->'themes', ${textArray(filters.tag)})`);
  if (filters.age !== undefined) {
    // Every recognised PEGI or ESRB label must fit; unrated games never match.
    where.push(sql`(SELECT max(a.age) FROM jsonb_to_recordset(game.details->'ageRatings')
      AS r(organization text, rating text) JOIN ${RATING_AGES}
      ON a.org = r.organization AND r.rating IN (a.rating, a.age::text, 'PEGI ' || a.age)) <= ${filters.age}`);
  }
  if (filters.critic !== undefined) where.push(sql`${criticScore} >= ${filters.critic}`);
  if (filters.ttbHours !== undefined) {
    // Missing and zero estimates are unknown. IGDB stores durations in seconds.
    where.push(
      sql`(game.details->'timeToBeat'->>'main')::int BETWEEN 1 AND ${filters.ttbHours * 3600}`,
    );
  }
  if (filters.reviewBand !== undefined) {
    // Compare the exact share, widening before multiplication for large review totals.
    where.push(sql`EXISTS (
      SELECT 1 FROM game_steam_apps steam
      WHERE steam.app_id = game.steam_app_id AND ${freshSteamReviews}
        AND steam.review_total > 0
        AND steam.review_positive::bigint * 100 >= steam.review_total::bigint * ${filters.reviewBand}::bigint
    )`);
  }
  return where;
}

export const criticScore = sql`(game.details->'critics'->>'score')::numeric`;
