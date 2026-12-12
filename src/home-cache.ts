import { databaseUrl } from "./db/connection";
import type { Db } from "./db/index";
import type { Env } from "./env";
import {
  listPublishedFeatured,
  listVisibleFeatured,
  type PublishedFeatured,
  type VisibleFeatured,
} from "./featured";
import { currentlyVisible } from "./featured-status";
import { loadHomeUpcomingMerged, type HomeUpcomingMerged } from "./events/reads";
import type { DiscordEventsSource } from "./events/discord-transients-types";
import { safeRequestId } from "./request-log";

export const HOME_GUEST_CACHE_TTL_MS = 60_000;

type UpcomingEntry = { value: HomeUpcomingMerged; expiresAt: number; gen: number };
type FeaturedEntry = { value: PublishedFeatured[]; expiresAt: number; gen: number };

const upcomingByUrl = new Map<string, UpcomingEntry>();
const featuredByUrl = new Map<string, FeaturedEntry>();
const upcomingByDb = new WeakMap<object, UpcomingEntry>();
const featuredByDb = new WeakMap<object, FeaturedEntry>();

let generation = 0;

type EnvWithAdminDb = Env & { ADMIN_DB?: Db };

function injectedDb(env: Env): Db | undefined {
  return (env as EnvWithAdminDb).ADMIN_DB;
}

function urlKey(env: Env): string {
  return databaseUrl(env) ?? "no-db";
}

function clearMemory(): void {
  upcomingByUrl.clear();
  featuredByUrl.clear();
  generation++;
}

/**
 * Retire every homepage guest entry. Called after a committed featured or
 * event mutation (never on a refusal or a rollback), so the next homepage
 * fetch in this isolate re-reads the new rows. Other isolates converge when
 * their in-memory TTL (at most HOME_GUEST_CACHE_TTL_MS) lapses, the same
 * bound `src/events/anon-cache.ts` accepts. Callers must await this so the
 * generation bump lands before the write's redirect goes out.
 */
export async function retireHomeGuestCache(): Promise<void> {
  clearMemory();
}

export function __resetHomeGuestCacheForTests(): void {
  clearMemory();
}

function readUpcomingMemory(key: string, injected: Db | undefined): HomeUpcomingMerged | undefined {
  const now = Date.now();
  const memory = injected ? upcomingByDb.get(injected) : upcomingByUrl.get(key);
  if (memory && memory.gen === generation && now < memory.expiresAt) return memory.value;
  return undefined;
}

function storeUpcomingMemory(
  key: string,
  injected: Db | undefined,
  value: HomeUpcomingMerged,
  genAtStart?: number,
): void {
  if (value.unavailable || value.discordFailed) return;
  if (genAtStart !== undefined && genAtStart !== generation) return;
  const entry = { value, expiresAt: Date.now() + HOME_GUEST_CACHE_TTL_MS, gen: generation };
  if (injected) upcomingByDb.set(injected, entry);
  else upcomingByUrl.set(key, entry);
}

function readFeaturedMemory(
  key: string,
  injected: Db | undefined,
): PublishedFeatured[] | undefined {
  const now = Date.now();
  const memory = injected ? featuredByDb.get(injected) : featuredByUrl.get(key);
  if (memory && memory.gen === generation && now < memory.expiresAt) return memory.value;
  return undefined;
}

function storeFeaturedMemory(
  key: string,
  injected: Db | undefined,
  value: PublishedFeatured[],
  genAtStart?: number,
): void {
  if (value.length === 0) return;
  if (genAtStart !== undefined && genAtStart !== generation) return;
  const entry = { value, expiresAt: Date.now() + HOME_GUEST_CACHE_TTL_MS, gen: generation };
  if (injected) featuredByDb.set(injected, entry);
  else featuredByUrl.set(key, entry);
}

/**
 * Guest-invariant homepage teaser with a short-TTL isolate-local layer. The
 * merged read keeps its own deadline/degrade contract; this wrapper only adds
 * cross-request reuse and never throws.
 */
export async function cachedHomeUpcoming(
  env: Env,
  openDb: () => Promise<Db | null>,
  getDiscordSource: () => DiscordEventsSource,
  now = new Date(),
  requestId?: string,
): Promise<HomeUpcomingMerged> {
  const injected = injectedDb(env);
  const key = urlKey(env);
  try {
    const hit = readUpcomingMemory(key, injected);
    if (hit) return hit;
  } catch {}
  const genAtStart = generation;
  let value: HomeUpcomingMerged;
  try {
    value = await loadHomeUpcomingMerged(openDb, getDiscordSource, now, requestId);
  } catch {
    return { items: [], unavailable: true, discordFailed: false };
  }
  try {
    storeUpcomingMemory(key, injected, value, genAtStart);
  } catch {}
  return value;
}

export async function cachedFeatured(
  env: Env,
  openDb: () => Promise<Db | null>,
  now = new Date(),
  requestId?: string,
): Promise<VisibleFeatured[]> {
  const visibleAt = (rows: PublishedFeatured[]): VisibleFeatured[] =>
    rows
      .filter((row) =>
        currentlyVisible({ isPublished: true, startsAt: row.startsAt, endsAt: row.endsAt }, now),
      )
      .map((row) => ({
        id: row.id,
        title: row.title,
        body: row.body,
        url: row.url,
        imageUrl: row.imageUrl,
        imageAlt: row.imageAlt,
      }));
  const injected = injectedDb(env);
  const key = urlKey(env);
  try {
    const hit = readFeaturedMemory(key, injected);
    if (hit) return visibleAt(hit);
  } catch {}
  const genAtStart = generation;
  let value: PublishedFeatured[];
  try {
    const db = await openDb();
    const status = { saturated: false };
    value = db ? await listPublishedFeatured(db, now, status) : [];
    if (db && status.saturated) return await listVisibleFeatured(db, now, true);
  } catch {
    console.warn("Home featured unavailable; serving the fallback.", {
      request_id: safeRequestId(requestId),
      exception: "ReadFailure",
    });
    return [];
  }
  try {
    storeFeaturedMemory(key, injected, value, genAtStart);
  } catch {}
  return visibleAt(value);
}
