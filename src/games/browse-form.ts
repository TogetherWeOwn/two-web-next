import {
  GAMES_DECK_VERIFIED,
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

export function normalizeGamesSearch(search: URLSearchParams): string | null {
  const blankable: string[] = [...RANGES.flat(), "when", "genre", "tag"];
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

export function gamesIndexHref(sort: string, page = 1, query?: GamesQuery) {
  const params = new URLSearchParams(query?.params);
  if (sort !== defaultGamesSort(query)) params.set("sort", sort);
  if (page > 1) params.set("page", String(page));
  const search = params.toString();
  return search ? `/games?${search}` : "/games";
}

export function gamesTitleSearch(sort: string, query: GamesQuery) {
  const params = new URLSearchParams(query.params.filter(([name]) => name !== "q"));
  if (sort !== defaultGamesSort(query)) params.set("sort", sort);
  const search = params.toString();
  const title = query.filters.q;
  return {
    value: title ?? "",
    maxLength: GAMES_TITLE_QUERY_MAX,
    hidden: [...params],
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
  deck: () => "Steam Deck Verified",
};

function refinementRemovals(query: GamesQuery, deals: boolean, sort: string, deck: boolean) {
  return query.params.flatMap(([name = "", value = ""], index) => {
    const label = REFINEMENT_LABELS[name];
    if (!label) return [];
    const kept = query.params.filter((_, i) => i !== index);
    const next =
      parseGamesQuery(new URLSearchParams(kept), deals, deck) ??
      parseGamesQuery(
        new URLSearchParams(kept.filter(([key]) => key !== PARTNER[name])),
        deals,
        deck,
      );
    return next ? [{ label: label(value), href: gamesIndexHref(sort, 1, next) }] : [];
  });
}

export function gamesFilterForm(
  query: GamesQuery,
  deals: boolean,
  sort: string,
  publishedThemes: readonly string[],
  subscriptionsOn: boolean,
  deckAvailable = false,
) {
  const f = query.filters;
  const hidden: [string, string][] = f.q ? [["q", f.q]] : [];
  const [theme = "", ...otherThemes] = f.tag ?? [];
  const presets = Object.keys(GAMES_PRESETS) as GamesPreset[];
  const [genre = "", ...otherGenres] = f.genre ?? [];
  const genres = new Set(Object.keys(GAMES_GENRE_PAGES));
  if (genre) genres.add(genre);
  for (const name of otherGenres) genres.delete(name);
  const selectedPlatforms = new Set(f.platform);
  const optionalPlatforms = GAMES_FORM_PLATFORMS.filter(
    ([name]) => !selectedPlatforms.has(name),
  ).slice(0, GAMES_FILTER_LIST_LIMIT - selectedPlatforms.size);
  return {
    deals,
    sort: sort === "popular" ? "" : sort,
    presets: presets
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
    deckVerified: deckAvailable ? f.deck === GAMES_DECK_VERIFIED : null,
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
    hidden,
    clearHref:
      query.params.length > hidden.length
        ? f.q
          ? `/games?${new URLSearchParams(hidden)}`
          : "/games"
        : null,
    active: query.params.length > 0,
    filtered: query.params.some(([name]) => name !== "q" && name !== "preset"),
    removals: refinementRemovals(query, deals, sort, deckAvailable),
  };
}

export type GamesFilterFormModel = ReturnType<typeof gamesFilterForm>;
