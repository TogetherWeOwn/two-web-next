import {
  GAMES_FILTER_AGES,
  GAMES_FILTER_LIST_LIMIT,
  GAMES_PRESETS,
  GAMES_TITLE_QUERY_MAX,
  GAMES_TTB_HOURS,
  type GamesPreset,
  type GamesQuery,
  formatGamesPrice,
  parseGamesPriceInput,
  parseGamesQuery,
} from "./browse-filters";
import { GAMES_GENRE_PAGES } from "./collection-pages";
import { SUBSCRIPTION_SERVICES } from "./subscription-services";

const PRESET_LABELS: Record<GamesPreset, string> = {
  popular: "Popular",
  new: "New releases",
  upcoming: "Upcoming",
  preorders: "Pre-orders",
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
const yearInput = (value: string) => {
  const year = Number(value);
  return NUMBER.test(value) && Number.isSafeInteger(year) ? String(year) : "";
};
const priceInput = (value: string) => formatGamesPrice(parseGamesPriceInput(value));
const RANGE_INPUTS = {
  from: yearInput,
  to: yearInput,
  ttb: yearInput,
  price_min: priceInput,
  price_max: priceInput,
  review_min: yearInput,
  critic: yearInput,
};

/** Cleans title search and blank fields, canonicalises numbers and orders ranges. */
export function normalizeGamesSearch(search: URLSearchParams): string | null {
  const blankable: string[] = [...RANGES.flat(), "when", "genre", "tag"];
  // Keep repeated thresholds intact so the parser can reject them, even with a blank value.
  for (const name of ["age", "review_min", "ttb", "critic"])
    if (search.getAll(name).length === 1) blankable.push(name);
  const kept = new URLSearchParams([...search].filter(([k, v]) => v || !blankable.includes(k)));
  let changed = [...kept].length !== [...search].length;
  const [title, repeated] = kept.getAll("q");
  if (title !== undefined && repeated === undefined) {
    const trimmed = title.trim();
    if (!trimmed) kept.delete("q");
    else if (trimmed !== title) kept.set("q", trimmed);
    changed ||= !trimmed || trimmed !== title;
  }
  for (const name of [...RANGES.flat(), "review_min", "ttb", "critic"] as const) {
    const [value, repeat] = kept.getAll(name);
    if (value === undefined || repeat !== undefined) continue;
    const canonical = RANGE_INPUTS[name](value);
    if (canonical && canonical !== value) {
      kept.set(name, canonical);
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

/** The title search form: it keeps every other param and the sort, and can clear its own query. */
export function gamesTitleSearch(sort: string, query: GamesQuery) {
  const params = new URLSearchParams(query.params.filter(([name]) => name !== "q"));
  if (sort !== defaultGamesSort(query)) params.set("sort", sort);
  const search = params.toString();
  const title = query.filters.q;
  return {
    value: title ?? "",
    maxLength: GAMES_TITLE_QUERY_MAX,
    hidden: [...params] as [string, string][],
    clearHref: title ? (search ? `/games?${search}` : "/games") : null,
  };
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

/** Form state from the effective filters, so the form never submits a contradicting preset. */
export function gamesFilterForm(
  query: GamesQuery,
  deals: boolean,
  sort: string,
  publishedThemes: readonly string[],
  subscriptionsOn: boolean,
) {
  const f = query.filters;
  const [theme = "", ...otherThemes] = f.tag ?? [];
  const presets = Object.keys(GAMES_PRESETS) as GamesPreset[];
  const [genre = "", ...otherGenres] = f.genre ?? [];
  const genres = new Set(Object.keys(GAMES_GENRE_PAGES));
  // Keep the first URL genre in the menu and make the other URL genres removable.
  if (genre) genres.add(genre);
  for (const name of otherGenres) genres.delete(name);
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
    priceMin: formatGamesPrice(f.priceMinCents),
    priceMax: formatGamesPrice(f.priceMaxCents),
    low: f.historicalLow === true,
    from: f.releasedFrom === undefined ? "" : String(f.releasedFrom),
    to: f.releasedTo === undefined ? "" : String(f.releasedTo),
    when: f.when ?? "",
    reviewMin: f.reviewBand === undefined ? "" : String(f.reviewBand),
    preorder: f.preorder === true,
    genre,
    genres: [...genres],
    otherGenres,
    age: f.age === undefined ? "" : String(f.age),
    ages: GAMES_FILTER_AGES,
    playtime: {
      ...GAMES_TTB_HOURS,
      hours: f.ttbHours === undefined ? "" : String(f.ttbHours),
    },
    critic: f.critic === undefined ? "" : String(f.critic),
    platforms: [
      ...GAMES_FORM_PLATFORMS.filter(
        (item) => selectedPlatforms.has(item[0]) || optionalPlatforms.includes(item),
      ),
      ...[...selectedPlatforms].filter((n) => !LISTED.has(n)).map((n) => [n, n] as const),
    ].map(([name, label]) => ({ name, label, checked: selectedPlatforms.has(name) })),
    theme,
    // Keep themes from shared URLs editable, even when they drop out of the published catalog.
    otherThemes,
    themes: [...new Set([...publishedThemes, ...(theme ? [theme] : [])])]
      .filter((name) => !otherThemes.includes(name))
      .sort(),
    subscriptions: subscriptionsOn
      ? Object.entries(SUBSCRIPTION_SERVICES).map(([name, label]) => ({
          name,
          label,
          checked: f.subscription?.some((selected) => selected === name) ?? false,
        }))
      : [],
    hidden: (f.q === undefined ? [] : [["q", f.q]]) as [string, string][],
    active: query.params.length > 0,
    removals: refinementRemovals(query, deals, sort),
  };
}

export type GamesFilterFormModel = ReturnType<typeof gamesFilterForm>;
