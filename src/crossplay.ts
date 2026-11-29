export const CROSSPLAY_PATH = "/tools/crossplay-checker";
export const CROSSPLAY_MARKDOWN = `${CROSSPLAY_PATH}.md` as const;
export const CROSSPLAY_STYLESHEET = "/crossplay-checker.css";
export const CROSSPLAY_TITLE = "PS5, Xbox & PC Crossplay Checker";
export const CROSSPLAY_JOIN = "/join?source=seo_tool_crossplay";
const CROSSPLAY_CACHE = "public, max-age=3600";

const PLATFORM_LABELS = { pc: "PC", ps5: "PS5", xbox: "Xbox Series X|S" } as const;
type Platform = keyof typeof PLATFORM_LABELS;
const ALL_PLATFORMS = ["pc", "ps5", "xbox"] as const;
const MODE_LABELS = { coop: "Co-op", pvp: "Competitive multiplayer" };
type Mode = keyof typeof MODE_LABELS;
const MODE_OPTIONS = Object.entries(MODE_LABELS).map(([value, label]) => ({ value, label }));

const PLATFORM_OPTIONS = [
  { value: "pc", label: PLATFORM_LABELS.pc, platforms: ["pc"] },
  { value: "ps5", label: PLATFORM_LABELS.ps5, platforms: ["ps5"] },
  { value: "xbox", label: PLATFORM_LABELS.xbox, platforms: ["xbox"] },
  { value: "ps5-xbox", label: "PS5 + Xbox Series X|S", platforms: ["ps5", "xbox"] },
  { value: "ps5-pc", label: "PS5 + PC", platforms: ["ps5", "pc"] },
  { value: "xbox-pc", label: "Xbox Series X|S + PC", platforms: ["xbox", "pc"] },
  { value: "all", label: "Crossplay (PS5 · Xbox · PC)", platforms: ALL_PLATFORMS },
] as const;

const SQUAD_SIZES = [2, 3, 4] as const;
export const CROSSPLAY_FILTERS = [
  {
    name: "platforms",
    label: "Platforms playing together",
    any: "Any platforms",
    options: PLATFORM_OPTIONS,
  },
  {
    name: "size",
    label: "Squad size",
    any: "Any size",
    options: SQUAD_SIZES.map((size) => ({ value: String(size), label: `${size} players` })),
  },
  { name: "mode", label: "Play mode", any: "Any mode", options: MODE_OPTIONS },
] as const;

export const KIT_CROSSPLAY_ROUTES = [CROSSPLAY_PATH, CROSSPLAY_MARKDOWN].map(
  (path) => ({ method: "GET", path, enabled: true, reads: "public" }) as const,
);

// A pool represents platforms that can join the same party in the named mode.
// The slug is a stable public identifier. IGDB can enrich titles and aliases
// by ID while these curated mode, edition, and party rules remain authoritative.
export interface CrossplayGame {
  slug: string;
  title: string;
  aliases?: readonly string[];
  igdbId?: number;
  mode: Mode;
  activity: string;
  maxSquad: number;
  pools: readonly (readonly Platform[])[];
  note: string;
  source: string;
}

export const CROSSPLAY_GAMES: readonly CrossplayGame[] = [
  {
    slug: "deep-rock-galactic",
    title: "Deep Rock Galactic",
    aliases: ["DRG"],
    mode: "coop",
    activity: "Online missions",
    maxSquad: 4,
    pools: [["pc", "xbox"], ["ps5"]],
    note: "Xbox can team up with the Microsoft Store PC edition. Steam and PlayStation have separate pools.",
    source: "https://www.deeprockgalactic.com/crossplay-info",
  },
  {
    slug: "fortnite",
    title: "Fortnite",
    aliases: ["Fortnite Zero Build"],
    mode: "pvp",
    activity: "Zero Build Squads",
    maxSquad: 4,
    pools: [ALL_PLATFORMS],
    note: "Add friends through their Epic Games display names to get everyone into the same party.",
    source: "https://www.fortnite.com/zero-build",
  },
  {
    slug: "helldivers-2",
    title: "Helldivers 2",
    aliases: ["Helldivers II"],
    mode: "coop",
    activity: "Online missions",
    maxSquad: 4,
    pools: [ALL_PLATFORMS],
    note: "Enable crossplay and use an in-game friend code to add players on another platform.",
    source:
      "https://news.xbox.com/en-us/2025/08/26/helldivers-2-out-on-xbox-today-welcome-to-boot-camp/",
  },
  {
    slug: "it-takes-two",
    title: "It Takes Two",
    aliases: ["It Takes 2"],
    mode: "coop",
    activity: "Online story co-op",
    maxSquad: 2,
    pools: [["pc"], ["ps5"], ["xbox"]],
    note: "Friend’s Pass supports play within the same platform family, including across console generations.",
    source: "https://www.ea.com/games/it-takes-two/it-takes-two/features/itt-friends-pass",
  },
  {
    slug: "sea-of-thieves",
    title: "Sea of Thieves",
    aliases: ["SoT"],
    mode: "coop",
    activity: "Galleon crew",
    maxSquad: 4,
    pools: [ALL_PLATFORMS],
    note: "Use a Microsoft account and enable crossplay. Each crew shares a ship. High Seas also includes PvP.",
    source: "https://www.xbox.com/en-US/games/sea-of-thieves",
  },
  {
    slug: "warframe",
    title: "Warframe",
    mode: "coop",
    activity: "Standard online missions",
    maxSquad: 4,
    pools: [ALL_PLATFORMS],
    note: "Enable Cross Platform Play in settings. Some activities have their own party limits.",
    source: "https://www.warframe.com/news/cross-platform-play-is-live",
  },
];

export const formatPool = (pool: readonly Platform[]): string =>
  pool.map((platform) => PLATFORM_LABELS[platform]).join(" + ");

const searchKey = (text: string): string =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

export function crossplayResults(
  params: URLSearchParams,
  catalog: readonly CrossplayGame[] = CROSSPLAY_GAMES,
) {
  const game = params.get("game");
  const query = searchKey((params.get("q") ?? "").slice(0, 80));
  const platform = PLATFORM_OPTIONS.find(({ value }) => value === params.get("platforms"));
  const mode = MODE_OPTIONS.find(({ value }) => value === params.get("mode"))?.value ?? "";
  const size = params.get("size") ?? "";
  const squad = SQUAD_SIZES.some((count) => String(count) === size) ? size : "";
  const titlesFor = (entry: CrossplayGame) =>
    [entry.title, ...(entry.aliases ?? [])].map(searchKey);
  const selected = game
    ? catalog.find(({ slug }) => slug === game)
    : query && catalog.find((entry) => titlesFor(entry).includes(query));
  const candidates = selected
    ? [selected]
    : game
      ? []
      : catalog.filter((entry) => titlesFor(entry).some((title) => title.includes(query)));

  const filters = {
    // Reflect catalog matches only. Unmatched query text never enters the document.
    query: selected ? selected.title : candidates.length ? query : "",
    platforms: platform?.value ?? "",
    size: squad,
    mode,
  };
  const platformCount = platform?.platforms.length ?? 1;
  const squadSize = Number(squad);
  const results = candidates.flatMap((entry) => {
    const platformsFit =
      !platform || entry.pools.some((pool) => platform.platforms.every((id) => pool.includes(id)));
    const sizeAnswer = !squad
      ? null
      : squadSize < platformCount
        ? `Choose at least ${platformCount} players for these platforms.`
        : squadSize > entry.maxSquad
          ? `This mode supports up to ${entry.maxSquad} players.`
          : null;
    const modeFits = !mode || entry.mode === mode;
    if (!selected && (!platformsFit || sizeAnswer || !modeFits)) return [];
    const share = new URLSearchParams({ game: entry.slug });
    if (platform) share.set("platforms", platform.value);
    if (squad) share.set("size", squad);
    if (mode) share.set("mode", mode);
    return [
      {
        slug: entry.slug,
        title: entry.title,
        activity: entry.activity,
        maxSquad: entry.maxSquad,
        partyPools: entry.pools.map(formatPool).join(" / "),
        note: entry.note,
        source: entry.source,
        href: `${CROSSPLAY_PATH}?${share}`,
        modeLabel: MODE_LABELS[entry.mode],
        platformAnswer: platform ? `${platformsFit ? "Yes" : "No"} · ${platform.label}` : null,
        sizeAnswer,
        modeAnswer: modeFits ? null : "The listed mode differs from your filter.",
      },
    ];
  });
  return { filters, results, selected: Boolean(selected) };
}

export const crossplayCache = (params: URLSearchParams): string =>
  params.get("q") ? "private, no-store" : CROSSPLAY_CACHE;
