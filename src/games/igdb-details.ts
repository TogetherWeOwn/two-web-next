import { z } from "zod";

export const gameId = z.number().int().min(1).max(2_147_483_647);
export const pgText = z
  .string()
  .refine((value) => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value));
export const imageId = z.string().regex(/^[a-z0-9]{1,32}$/);
export const igdbSlug = z
  .string()
  .max(200)
  .regex(/^[a-z0-9]+(?:-+[a-z0-9]+)*$/);
const label = pgText.trim().min(1).max(200);
const named = z.object({ name: label });
const count = z.number().int().min(0).max(2_147_483_647);
const score = z.number().min(0).max(100);
const websiteType = z.enum([
  "official",
  "facebook",
  "twitter",
  "twitch",
  "instagram",
  "youtube",
  "reddit",
  "discord",
  "bluesky",
]);
const relatedGame = z.object({
  id: gameId,
  name: pgText.trim().min(1).max(500),
  slug: z
    .string()
    .max(200)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
});
const edition = relatedGame.extend({ version_parent: gameId, version_title: label.optional() });
const company = z.object({
  company: named,
  developer: z.boolean().optional(),
  publisher: z.boolean().optional(),
});
const release = z.object({
  platform: named,
  release_region: z.object({ region: label }).optional(),
  human: label,
  status: named.optional(),
});
const ageRating = z.object({
  organization: named,
  rating_category: z.object({ rating: label }),
  rating_content_descriptions: z.unknown().optional(),
});
const multiplayer = z.object({
  platform: named.optional(),
  campaigncoop: z.boolean().optional(),
  dropin: z.boolean().optional(),
  lancoop: z.boolean().optional(),
  offlinecoop: z.boolean().optional(),
  onlinecoop: z.boolean().optional(),
  splitscreen: z.boolean().optional(),
  splitscreenonline: z.boolean().optional(),
  offlinecoopmax: count.optional(),
  offlinemax: count.optional(),
  onlinecoopmax: count.optional(),
  onlinemax: count.optional(),
});
const dimension = gameId.max(20_000);
const image = z.object({ image_id: imageId, width: dimension, height: dimension });
const video = z.object({ name: label, video_id: z.string().regex(/^[a-zA-Z0-9_-]{11}$/) });
const website = z.object({
  type: z.object({ type: label.transform((type) => type.toLowerCase()).pipe(websiteType) }),
  url: pgText
    .max(2048)
    .transform((url) => {
      const parsed = URL.parse(url);
      return parsed?.protocol === "https:" && !parsed.username && !parsed.password
        ? parsed.href
        : "";
    })
    .pipe(z.string().min(1).max(2048)),
});
const external = z.object({
  external_game_source: z.object({ name: z.literal("Steam") }),
  uid: z.string().regex(/^[1-9][0-9]{0,9}$/),
  url: z
    .string()
    .regex(/^https:\/\/store\.steampowered\.com\/app\/[1-9][0-9]{0,9}(?:\/[A-Za-z0-9_.-]+)?\/?$/),
});
const seconds = count.max(31_536_000).optional();
const timeToBeat = z.object({
  game_id: gameId,
  hastily: seconds,
  normally: seconds,
  completely: seconds,
  count,
});
export const IGDB_POPULARITY_LABELS = {
  1: "Visit index",
  2: "Want-to-play index",
  3: "Playing index",
  4: "Played index",
  5: "Steam 24h peak (via IGDB)",
} as const;
const popularitySample = z.object({
  game_id: gameId,
  popularity_type: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
  calculated_at: z.number().int().positive().max(253_402_300_799),
  value: z.number().nonnegative(),
});

const expanded = z.looseObject({
  slug: igdbSlug.optional().catch(undefined),
  franchise: named.optional().catch(undefined),
  aggregated_rating: score.optional().catch(undefined),
  aggregated_rating_count: count.optional().catch(undefined),
  rating: score.optional().catch(undefined),
  rating_count: count.optional().catch(undefined),
  version_parent: relatedGame.optional().catch(undefined),
  version_title: label.optional().catch(undefined),
});

const relations = [
  "dlcs",
  "expansions",
  "standalone_expansions",
  "bundles",
  "version_parent",
  "similar_games",
];
export const detailFields = [
  "slug",
  "involved_companies.company.name,involved_companies.developer,involved_companies.publisher",
  "release_dates.platform.name,release_dates.release_region.region,release_dates.human,release_dates.status.name",
  "franchise.name,franchises.name,collections.name",
  "age_ratings.organization.name,age_ratings.rating_category.rating,age_ratings.rating_content_descriptions.description,age_ratings.rating_content_descriptions.description_type.name",
  "game_modes.name,player_perspectives.name,themes.name,keywords.name",
  "multiplayer_modes.platform.name,multiplayer_modes.campaigncoop,multiplayer_modes.dropin,multiplayer_modes.lancoop,multiplayer_modes.offlinecoop,multiplayer_modes.onlinecoop,multiplayer_modes.splitscreen,multiplayer_modes.splitscreenonline,multiplayer_modes.offlinecoopmax,multiplayer_modes.offlinemax,multiplayer_modes.onlinecoopmax,multiplayer_modes.onlinemax",
  "screenshots.image_id,screenshots.width,screenshots.height,artworks.image_id,artworks.width,artworks.height",
  "videos.name,videos.video_id,websites.type.type,websites.url",
  "external_games.external_game_source.name,external_games.uid,external_games.url",
  "aggregated_rating,aggregated_rating_count,rating,rating_count,version_title",
  ...relations.map((field) => `${field}.id,${field}.name,${field}.slug`),
].join(",");

export const detailRowLimits = {
  involved_companies: 50,
  release_dates: 100,
  franchises: 100,
  collections: 100,
  age_ratings: 30,
  "age_ratings.rating_content_descriptions": 50,
  game_modes: 100,
  player_perspectives: 100,
  themes: 100,
  keywords: 100,
  multiplayer_modes: 50,
  screenshots: 24,
  artworks: 24,
  videos: 20,
  websites: 50,
  external_games: 100,
  dlcs: 50,
  expansions: 50,
  standalone_expansions: 50,
  bundles: 50,
  similar_games: 50,
} as const;
type RowField = keyof typeof detailRowLimits;

function validRows<T>(schema: z.ZodType<T>, value: unknown, limit: number): T[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, limit).flatMap((raw) => {
    const result = schema.safeParse(raw);
    return result.success ? [result.data] : [];
  });
}

function nameList(rows: ReadonlyArray<{ name: string }>) {
  return [...new Set(rows.map(({ name }) => name))].sort();
}

export function detailExtras(times: unknown[], editions: unknown[], popularity: unknown[]) {
  return {
    times: validRows(timeToBeat, times, 500),
    editions: validRows(edition, editions, 500),
    popularity: validRows(popularitySample, popularity, 500).sort(
      (a, b) => b.calculated_at - a.calculated_at,
    ),
  };
}

const contentDescription = z.object({
  description: label.optional(),
  description_type: named.optional(),
});

export function projectIgdbDetails(
  id: number,
  row: unknown,
  extras: ReturnType<typeof detailExtras>,
) {
  const { data: game } = expanded.safeParse(row);
  if (!game) return null;
  const rows = <T>(schema: z.ZodType<T>, field: RowField) =>
    validRows(schema, game[field], detailRowLimits[field]);
  const companies = rows(company, "involved_companies");
  const names = (field: RowField) => nameList(rows(named, field));
  const links = (field: RowField) => rows(relatedGame, field).filter((game) => game.id !== id);
  const releases = rows(release, "release_dates");
  const descriptors = (value: unknown) =>
    [
      ...new Set(
        validRows(
          contentDescription,
          value,
          detailRowLimits["age_ratings.rating_content_descriptions"],
        ).flatMap(
          ({ description_type, description }) => description_type?.name ?? description ?? [],
        ),
      ),
    ].sort();
  const appIds = new Set(
    rows(external, "external_games").flatMap(({ uid, url }) =>
      new URL(url).pathname.split("/")[2] === uid && Number(uid) <= 4_294_967_295
        ? [Number(uid)]
        : [],
    ),
  );
  const timing = extras.times.find((time) => time.game_id === id && time.count > 0);
  const popularity = new Map<
    number,
    { type: keyof typeof IGDB_POPULARITY_LABELS; value: number; at: number }
  >();
  for (const sample of extras.popularity) {
    if (sample.game_id !== id || popularity.has(sample.popularity_type)) continue;
    popularity.set(sample.popularity_type, {
      type: sample.popularity_type,
      value: sample.value,
      at: sample.calculated_at,
    });
  }
  return {
    steamAppId: appIds.size === 1 ? ([...appIds][0] ?? null) : null,
    details: {
      igdbSlug: game.slug,
      developers: nameList(companies.filter((item) => item.developer).map((item) => item.company)),
      publishers: nameList(companies.filter((item) => item.publisher).map((item) => item.company)),
      releases: releases.map(({ platform, release_region, human, status }) => ({
        platform: platform.name,
        region: release_region?.region,
        date: human,
        status: status?.name,
      })),
      franchises: [
        ...new Set([...(game.franchise ? [game.franchise.name] : []), ...names("franchises")]),
      ],
      collections: names("collections"),
      ageRatings: rows(ageRating, "age_ratings").map((item) => ({
        organization: item.organization.name,
        rating: item.rating_category.rating,
        descriptors: descriptors(item.rating_content_descriptions),
      })),
      modes: names("game_modes"),
      multiplayer: rows(multiplayer, "multiplayer_modes"),
      perspectives: names("player_perspectives"),
      themes: names("themes"),
      keywords: names("keywords"),
      timeToBeat: timing
        ? {
            main: timing.hastily,
            extras: timing.normally,
            completionist: timing.completely,
            count: timing.count,
          }
        : null,
      screenshots: rows(image, "screenshots"),
      artworks: rows(image, "artworks"),
      videos: rows(video, "videos"),
      popularity: [...popularity.values()].sort((a, b) => a.type - b.type),
      websites: rows(website, "websites"),
      critics:
        game.aggregated_rating === undefined
          ? null
          : { score: game.aggregated_rating, count: game.aggregated_rating_count },
      players: game.rating === undefined ? null : { score: game.rating, count: game.rating_count },
      dlcs: links("dlcs"),
      expansions: [...links("expansions"), ...links("standalone_expansions")],
      bundles: links("bundles"),
      editions: extras.editions
        .filter((edition) => edition.version_parent === id && edition.id !== id)
        .slice(0, 50)
        .map(({ id, slug, name, version_title }) => ({ id, slug, name: version_title ?? name })),
      baseGame: game.version_parent && game.version_parent.id !== id ? game.version_parent : null,
      editionTitle: game.version_title,
      similar: links("similar_games"),
    },
  };
}

export type GameDetails = NonNullable<ReturnType<typeof projectIgdbDetails>>["details"];
