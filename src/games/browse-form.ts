import {
  GAMES_FILTER_LIST_LIMIT,
  GAMES_PRESETS,
  type GamesPreset,
  type GamesQuery,
  parseGamesQuery,
} from "./browse-filters";

const PRESET_LABELS: Record<GamesPreset, string> = {
  popular: "Popular",
  new: "New releases",
  upcoming: "Upcoming",
  "under-5": "Under $5",
  "under-10": "Under $10",
  free: "Free",
  acclaimed: "Acclaimed",
};

// IGDB platform names as the catalog stores them, with display labels.
export const GAMES_FORM_PLATFORMS = [
  ["PC (Microsoft Windows)", "PC"],
  ["Mac", "Mac"],
  ["Linux", "Linux"],
  ["PlayStation 5", "PlayStation 5"],
  ["Xbox Series X|S", "Xbox Series X|S"],
  ["Nintendo Switch", "Nintendo Switch"],
] as const;

const LISTED = new Set<string>(GAMES_FORM_PLATFORMS.map(([name]) => name));

const RANGES = [
  ["from", "to"],
  ["price_min", "price_max"],
] as const;

// HTML number-input syntax, such as "10.00" or "2e3"; anything else is left for the parser to refuse.
const NUMBER = /^\d*\.?\d+(e[+-]?\d+)?$/i;
const isNumber = (values: string[]) => values.length === 1 && NUMBER.test(values[0] as string);

/** Drops the form's blank fields, canonicalises its numbers and orders its ranges. */
export function normalizeGamesSearch(search: URLSearchParams): string | null {
  const blankable: string[] = [...RANGES.flat(), "when"];
  const kept = new URLSearchParams([...search].filter(([k, v]) => v || !blankable.includes(k)));
  let changed = [...kept].length !== [...search].length;
  for (const name of RANGES.flat()) {
    const values = kept.getAll(name);
    const n = Number(values[0]);
    if (isNumber(values) && Number.isSafeInteger(n) && String(n) !== values[0]) {
      kept.set(name, String(n));
      changed = true;
    }
  }
  for (const [low, high] of RANGES) {
    const [a, b] = [kept.getAll(low), kept.getAll(high)];
    if (isNumber(a) && isNumber(b) && Number(a[0]) > Number(b[0])) {
      kept.set(low, b[0] as string);
      kept.set(high, a[0] as string);
      changed = true;
    }
  }
  const query = kept.toString();
  return changed ? (query ? `/games?${query}` : "/games") : null;
}

export const defaultGamesSort = (query?: GamesQuery): string =>
  query?.preset ? GAMES_PRESETS[query.preset].sort : "popular";

/** The canonical /games href: sorted filter params, then a non-default sort and page. */
export function gamesIndexHref(sort: string, page = 1, query?: GamesQuery) {
  const params = new URLSearchParams(query?.params);
  if (sort !== defaultGamesSort(query)) params.set("sort", sort);
  if (page > 1) params.set("page", String(page));
  const search = params.toString();
  return search ? `/games?${search}` : "/games";
}

const PLATFORM_LABELS = new Map<string, string>(GAMES_FORM_PLATFORMS);
const PARTNER: Record<string, string> = { price_min: "price_max", price_max: "price_min" };
const REFINEMENT_LABELS: Record<string, (value: string) => string> = {
  price_min: (v) => `From $${v}`,
  price_max: (v) => `Up to $${v}`,
  low: () => "Historical lows only",
  from: (v) => `Released from ${v}`,
  to: (v) => `Released up to ${v}`,
  when: (v) => (v === "new" ? "Last 90 days" : "Upcoming"),
  preorder: () => "Pre-orders",
  platform: (v) => PLATFORM_LABELS.get(v) ?? v,
};

/**
 * One link per price, release, historical-low and platform value. Each drops only that value,
 * keeps the sort and returns to page one. Dropping an explicit price restores the preset cap it
 * overrode; if that cap sits below the remaining `price_min`, the minimum goes too, so the link
 * never leads to a 404.
 */
function refinementRemovals(query: GamesQuery, deals: boolean, sort: string) {
  return query.params.flatMap(([name = "", value = ""], index) => {
    const label = REFINEMENT_LABELS[name];
    if (!label) return [];
    const kept = query.params.filter((_, i) => i !== index);
    const next =
      parseGamesQuery(new URLSearchParams(kept), deals) ??
      parseGamesQuery(new URLSearchParams(kept.filter(([key]) => key !== PARTNER[name])), deals);
    return next ? [{ label: label(value), href: gamesIndexHref(sort, 1, next) }] : [];
  });
}

const dollars = (cents: number | undefined, round: (n: number) => number) =>
  cents === undefined ? "" : String(round(cents / 100));

/** Form state from the effective filters, so the form never submits a contradicting preset. */
export function gamesFilterForm(query: GamesQuery, deals: boolean, sort: string) {
  const f = query.filters;
  const presets = Object.keys(GAMES_PRESETS) as GamesPreset[];
  const selectedPlatforms = new Set(f.platform);
  // Keep every selection and offer only as many more choices as the form can submit.
  const optionalPlatforms = GAMES_FORM_PLATFORMS.filter(
    ([name]) => !selectedPlatforms.has(name),
  ).slice(0, GAMES_FILTER_LIST_LIMIT - selectedPlatforms.size);
  return {
    deals,
    sort: sort === "popular" ? "" : sort,
    presets: presets
      // Popular is the unfiltered default, already the first sort link.
      .filter((preset) => preset !== "popular")
      .filter((preset) => deals || !("deals" in GAMES_PRESETS[preset]))
      .map((preset) => ({
        value: preset,
        label: PRESET_LABELS[preset],
        href: `/games?preset=${preset}`,
        current: preset === query.preset,
      })),
    // Presets cap prices in cents ("Under $5" is up to $4.99); whole dollars round outward.
    priceMin: dollars(f.priceMinCents, Math.floor),
    priceMax: dollars(f.priceMaxCents, Math.ceil),
    low: f.historicalLow === true,
    from: f.releasedFrom === undefined ? "" : String(f.releasedFrom),
    to: f.releasedTo === undefined ? "" : String(f.releasedTo),
    when: f.when ?? "",
    preorder: f.preorder === true,
    platforms: [
      ...GAMES_FORM_PLATFORMS.filter(
        (item) => selectedPlatforms.has(item[0]) || optionalPlatforms.includes(item),
      ),
      ...[...selectedPlatforms].filter((n) => !LISTED.has(n)).map((n) => [n, n] as const),
    ].map(([name, label]) => ({ name, label, checked: selectedPlatforms.has(name) })),
    hidden: [
      ...(f.genre ?? []).map((value) => ["genre", value]),
      ...(f.tag ?? []).map((value) => ["tag", value]),
      ...(f.age === undefined ? [] : [["age", String(f.age)]]),
      ...(f.critic === undefined ? [] : [["critic", String(f.critic)]]),
      ...(f.ttbHours === undefined ? [] : [["ttb", String(f.ttbHours)]]),
    ] as [string, string][],
    active: query.params.length > 0,
    removals: refinementRemovals(query, deals, sort),
  };
}

export type GamesFilterFormModel = ReturnType<typeof gamesFilterForm>;
