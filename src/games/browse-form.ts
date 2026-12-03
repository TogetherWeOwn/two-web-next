import { GAMES_PRESETS, type GamesPreset, type GamesQuery } from "./browse-filters";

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

/**
 * The form submits blank fields and cannot order a range; returns the cleaned
 * `/games` target when anything changed, otherwise null.
 */
export function normalizeGamesSearch(search: URLSearchParams): string | null {
  const kept = new URLSearchParams([...search].filter(([, value]) => value !== ""));
  let changed = [...kept].length !== [...search].length;
  for (const name of RANGES.flat()) {
    // Number inputs also submit forms such as "10.00" or "2e3"; keep whole numbers canonical.
    const [value, ...rest] = kept.getAll(name);
    const n = Number(value);
    if (value && !rest.length && Number.isSafeInteger(n) && n >= 0 && String(n) !== value) {
      kept.set(name, String(n));
      changed = true;
    }
  }
  for (const [low, high] of RANGES) {
    const [a, b] = [kept.getAll(low), kept.getAll(high)];
    if (a.length === 1 && b.length === 1 && Number(a[0]) > Number(b[0])) {
      kept.set(low, b[0] as string);
      kept.set(high, a[0] as string);
      changed = true;
    }
  }
  const query = kept.toString();
  return changed ? (query ? `/games?${query}` : "/games") : null;
}

const dollars = (cents: number | undefined, round: (n: number) => number) =>
  cents === undefined ? "" : String(round(cents / 100));

/**
 * Form state from the effective filters, preset included, so the form submits
 * explicit values and never a preset that could contradict them.
 */
export function gamesFilterForm(query: GamesQuery, deals: boolean, sort: string) {
  const f = query.filters;
  const presets = Object.keys(GAMES_PRESETS) as GamesPreset[];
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
      ...GAMES_FORM_PLATFORMS,
      // Platforms outside the list stay selected rather than dropped.
      ...(f.platform ?? []).filter((n) => !LISTED.has(n)).map((n) => [n, n] as const),
    ].map(([name, label]) => ({ name, label, checked: f.platform?.includes(name) ?? false })),
    hidden: [
      ...(f.genre ?? []).map((value) => ["genre", value]),
      ...(f.tag ?? []).map((value) => ["tag", value]),
      ...(f.age === undefined ? [] : [["age", String(f.age)]]),
      ...(f.critic === undefined ? [] : [["critic", String(f.critic)]]),
      ...(f.ttbHours === undefined ? [] : [["ttb", String(f.ttbHours)]]),
    ] as [string, string][],
    active: query.params.length > 0,
  };
}

export type GamesFilterFormModel = ReturnType<typeof gamesFilterForm>;
