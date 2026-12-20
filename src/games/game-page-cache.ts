import type { GameUpcomingEvent } from "../events/reads";
import type { CatalogGameMeta, LoadedCatalogGame } from "./catalog";
import type { GdaGamePageMeta } from "./gda-read";
import type { OfferSelection } from "./offer-selection";

export const GAME_PAGE_CACHE_NAME = "two-game-page-v1";
export const GAME_PAGE_CACHE_MAX_TTL_SECONDS = 60;
export const GAME_PAGE_STALE_CACHE_TTL_SECONDS = 15;
export const GAME_PAGE_404_CACHE_TTL_SECONDS = 15;
export const GAME_PAGE_VIEW_BATCH_SIZE = 100;

export type CachedUpcomingEvent = {
  eventKey: string;
  title: string;
  startsAt: string;
  endsAt: string;
};

export type CachedPublicReview = {
  id: string;
  rating: number;
  body: string | null;
  createdAt: string;
};

export type CachedPublicReviews = {
  score: { average: number; count: number } | null;
  reviews: CachedPublicReview[];
};

export type CachedCatalogEntry =
  | {
      kind: "found";
      expiresAt: number;
      game: LoadedCatalogGame;
      upcomingEvents: CachedUpcomingEvent[];
      publicReviews: CachedPublicReviews | null;
    }
  | {
      kind: "missing";
      expiresAt: number;
    };

export type CachedGdaEntry<T> = {
  expiresAt: number;
  result: T;
};

type CacheLike = Pick<Cache, "match" | "put">;

export function serializeUpcomingEvents(
  events: readonly GameUpcomingEvent[],
): CachedUpcomingEvent[] {
  return events.map(({ eventKey, title, startsAt, endsAt }) => ({
    eventKey,
    title,
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
  }));
}

export function serializePublicReviews(reviews: {
  score: { average: number; count: number } | null;
  reviews: readonly { id: string; rating: number; body: string | null; createdAt: Date | string }[];
}): CachedPublicReviews {
  return {
    score: reviews.score ? { average: reviews.score.average, count: reviews.score.count } : null,
    reviews: reviews.reviews.map(({ id, rating, body, createdAt }) => ({
      id,
      rating,
      body,
      createdAt: createdAt instanceof Date ? createdAt.toISOString() : String(createdAt),
    })),
  };
}

function clampTtlSeconds(maxSeconds: number, deadlinesMs: readonly number[], now: number): number {
  let ttl = maxSeconds;
  for (const ms of deadlinesMs) {
    if (!Number.isFinite(ms)) continue;
    ttl = Math.min(ttl, Math.floor((ms - now) / 1000) - 1);
  }
  return ttl > 0 ? ttl : 0;
}

export function catalogCacheTtlSeconds(
  meta: CatalogGameMeta | null,
  deals: readonly { validUntil: string }[],
  upcomingEvents: readonly { endsAt: string }[],
  now = Date.now(),
): number {
  const maxTtl = meta?.stale ? GAME_PAGE_STALE_CACHE_TTL_SECONDS : GAME_PAGE_CACHE_MAX_TTL_SECONDS;
  const deadlines: number[] = [];
  for (const deal of deals) deadlines.push(Date.parse(deal.validUntil));
  for (const event of upcomingEvents) deadlines.push(Date.parse(event.endsAt));
  if (!meta?.stale && meta?.staleAt) deadlines.push(Date.parse(meta.staleAt));
  return clampTtlSeconds(maxTtl, deadlines, now);
}

export function gdaCacheTtlSeconds(meta: GdaGamePageMeta, now = Date.now()): number {
  if (!meta.cacheable) return 0;
  const deadlines = meta.minExpiryMs === null ? [] : [meta.minExpiryMs];
  return clampTtlSeconds(GAME_PAGE_CACHE_MAX_TTL_SECONDS, deadlines, now);
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function databaseScopeHash(dbUrl: string): Promise<string> {
  return (await sha256Hex(dbUrl)).slice(0, 24);
}

export async function catalogCacheKey(params: {
  version: string;
  dbScope: string;
  origin: string;
  slug: string;
  dealsEnabled: boolean;
  includeSteamStore: boolean;
  rankScope: "global" | "community" | "none";
  reviewsEnabled: boolean;
}): Promise<string> {
  const hash = await sha256Hex(JSON.stringify(params));
  return `https://cache.two.internal/v1/game-catalog/${encodeURIComponent(params.slug)}/${hash}`;
}

export async function gdaCacheKey(params: {
  version: string;
  gdaApiUrl: string;
  igdbId: number;
  slug: string;
  priceAppId: number | null;
  includeGlobalRank: boolean;
  asked: Omit<OfferSelection, "gameId"> | null;
  localName: string;
  localGenres: readonly string[];
  localPlatforms: readonly string[];
  localReleaseDate: string | null;
  deals: readonly {
    id: string;
    store: string;
    currency: string;
    amount: number;
    href: string;
    observedAt: string;
    validUntil: string;
    sponsored: boolean;
  }[];
}): Promise<string> {
  const hash = await sha256Hex(JSON.stringify(params));
  return `https://cache.two.internal/v1/game-gda/${encodeURIComponent(params.slug)}/${hash}`;
}

export async function openGamePageCache(): Promise<CacheLike | null> {
  if (typeof caches === "undefined" || typeof caches.open !== "function") return null;
  try {
    return await caches.open(GAME_PAGE_CACHE_NAME);
  } catch {
    return null;
  }
}

export async function readCachedJson<T extends { expiresAt: number }>(
  cache: CacheLike | null,
  keyUrl: string,
  now = Date.now(),
): Promise<T | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(new Request(keyUrl));
    if (!hit) return null;
    const parsed = (await hit.json()) as T;
    if (typeof parsed?.expiresAt !== "number" || parsed.expiresAt <= now) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeCachedJson(
  cache: CacheLike | null,
  keyUrl: string,
  value: unknown,
  ttlSeconds: number,
  background: (work: Promise<unknown>) => void,
): void {
  if (!cache || ttlSeconds <= 0) return;
  const response = new Response(JSON.stringify(value), {
    headers: {
      "content-type": "application/json",
      "cache-control": `public, max-age=${ttlSeconds}, must-revalidate`,
    },
  });
  background(
    cache.put(new Request(keyUrl), response).catch(() => {
      console.warn("Game page cache write unavailable");
    }),
  );
}

const pendingViews = new Map<string, number>();

export function takePendingViews(dbScope: string, igdbId: number): number {
  const key = `${dbScope}:${igdbId}`;
  const pending = pendingViews.get(key) ?? 0;
  if (pending > 0) pendingViews.delete(key);
  return pending;
}

export function bufferGamePageView(
  dbScope: string,
  igdbId: number,
  batchSize = GAME_PAGE_VIEW_BATCH_SIZE,
): number {
  const key = `${dbScope}:${igdbId}`;
  const next = (pendingViews.get(key) ?? 0) + 1;
  if (next >= batchSize) {
    pendingViews.delete(key);
    return next;
  }
  pendingViews.set(key, next);
  return 0;
}

export function resetGamePageViewBufferForTests(): void {
  pendingViews.clear();
}
