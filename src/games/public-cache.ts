import type { EnvWithAdminDb } from "../admin/db";

const DEFAULT_TTL_MS = 60_000;
const MAX_ENTRIES = 128;

type Entry<T> = { value: T; expiresAt: number };

const values = new Map<string, Entry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();

export function canUsePublicCatalogCache(env: EnvWithAdminDb): boolean {
  return !env.ADMIN_DB;
}

export function clearPublicCatalogCache(): void {
  values.clear();
  inflight.clear();
}

export async function cachedPublicCatalogRead<T>(
  env: EnvWithAdminDb,
  key: string,
  read: () => Promise<T>,
  ttlMs = DEFAULT_TTL_MS,
): Promise<T> {
  if (!canUsePublicCatalogCache(env)) return read();
  const now = Date.now();
  const hit = values.get(key);
  if (hit && hit.expiresAt > now) {
    values.delete(key);
    values.set(key, hit);
    return hit.value as T;
  }
  if (hit) values.delete(key);

  const pending = inflight.get(key);
  if (pending) return pending as Promise<T>;

  const work = read()
    .then((value) => {
      values.set(key, { value, expiresAt: Date.now() + ttlMs });
      while (values.size > MAX_ENTRIES) {
        const oldest = values.keys().next().value;
        if (oldest === undefined) break;
        values.delete(oldest);
      }
      return value;
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, work);
  return work;
}
