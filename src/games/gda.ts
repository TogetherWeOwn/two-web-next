import type { Env } from "../env";

// Read-only client for the Game Data API (TogetherWeOwn/game-data-api). TWO web
// is an ordinary keyed customer: no code imports and no shared database. Types
// are hand-written from the fields TWO web reads in GDA's published OpenAPI 3.1
// contract (`GET /v1/openapi.json`); re-check them when its `info.version` moves.
export const GDA_CONTRACT_VERSION = "0.1.0";
export const GDA_TIMEOUT_MS = 1_500;
// Below the 15-minute life of the signed image URLs in display responses.
export const GDA_CACHE_SECONDS = 300;
const MAX_BODY_BYTES = 256 * 1024;
const STEAM_APP_ID = /^[1-9][0-9]{0,9}$/;

export const GDA_REGIONS = ["us", "gb", "de", "jp", "br", "ca"] as const;
export type GdaRegion = (typeof GDA_REGIONS)[number];

type GdaMetadata = { first_release_date?: number | null; genres?: string[]; platforms?: string[] };
export type GdaGame = {
  id: string;
  slug: string;
  external_ids: Partial<Record<string, string[]>>;
  display?: { name?: string; metadata?: GdaMetadata | null };
};
type GdaAmount = { currency: string; exponent: number; initialMinor: number; finalMinor: number };
export type GdaPrice = {
  region: string;
  status: "priced" | "no_price" | "unavailable" | "stale";
  price: GdaAmount | null;
};
export type GdaSteamPrices = { store: string; productId: string; prices: GdaPrice[] };

type Transport = "timeout" | "network" | "invalid";
export type GdaFailure =
  | Transport
  | "moved"
  | "not_found"
  | "unauthorized"
  | "limited"
  | "upstream";
export type GdaResult<T> =
  | { ok: true; data: T; cached: boolean }
  | { ok: false; reason: GdaFailure; status?: number };

export type GdaClient = {
  gameBySlug(slug: string): Promise<GdaResult<GdaGame>>;
  steamPrices(appId: string, region: GdaRegion): Promise<GdaResult<GdaSteamPrices>>;
};

type GdaEnv = Pick<Env, "GDA_ENABLED" | "GDA_API_URL" | "GDA_API_KEY">;
type GdaCache = Pick<Cache, "match" | "put">;
type Options = { fetcher?: typeof fetch; cache?: GdaCache | null; timeoutMs?: number };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isGame = (value: unknown): value is GdaGame =>
  isObject(value) &&
  typeof value.id === "string" &&
  typeof value.slug === "string" &&
  isObject(value.external_ids);

const isSteamPrices = (value: unknown): value is GdaSteamPrices =>
  isObject(value) &&
  Array.isArray(value.prices) &&
  value.prices.every((price) => isObject(price) && typeof price.status === "string");

const FAILURES: Record<number, GdaFailure> = {
  401: "unauthorized",
  403: "unauthorized",
  404: "not_found",
  429: "limited",
};
const failure = (status: number): GdaFailure =>
  status >= 300 && status < 400 ? "moved" : (FAILURES[status] ?? "upstream");

// Isolated named cache: entries never answer visitor requests on the zone.
async function defaultCache(): Promise<GdaCache | null> {
  return typeof caches === "undefined" ? null : caches.open("gda").catch(() => null);
}

/**
 * Returns null, and so makes no request, unless `GDA_ENABLED` is exactly `true`
 * and both `GDA_API_URL` (https) and the `GDA_API_KEY` secret are set. Results
 * never throw and never carry the key.
 */
export function gdaClient(env: GdaEnv, options: Options = {}): GdaClient | null {
  if (env.GDA_ENABLED !== "true" || !env.GDA_API_KEY || !env.GDA_API_URL) return null;
  const base = URL.parse(env.GDA_API_URL);
  if (!base || base.protocol !== "https:") return null;
  const origin = base.href;
  const authorization = `Bearer ${env.GDA_API_KEY}`;
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? GDA_TIMEOUT_MS;
  const cache = options.cache === undefined ? defaultCache() : Promise.resolve(options.cache);

  const parse = (text: string, field?: string): unknown => {
    try {
      const body: unknown = JSON.parse(text);
      return field ? (isObject(body) ? body[field] : null) : body;
    } catch {
      return null;
    }
  };

  async function get<T>(
    path: string,
    valid: (value: unknown) => value is T,
    field?: string,
  ): Promise<GdaResult<T>> {
    const url = new URL(path, origin).toString();
    const store = await cache;
    const hit = await store?.match(url).catch(() => undefined);
    const cached = hit && parse(await hit.text().catch(() => ""), field);
    if (valid(cached)) return { ok: true, data: cached, cached: true };
    let text: string;
    try {
      const response = await fetcher(url, {
        headers: { authorization, accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const tooLarge = Number(response.headers.get("content-length")) > MAX_BODY_BYTES;
      if (response.status !== 200 || tooLarge) {
        await response.body?.cancel().catch(() => {});
        if (tooLarge) return { ok: false, reason: "invalid" };
        return { ok: false, reason: failure(response.status), status: response.status };
      }
      text = await response.text();
    } catch (error) {
      // Runtime errors can carry request details. Surface only a fixed label.
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return { ok: false, reason: timedOut ? "timeout" : "network" };
    }
    const data = text.length > MAX_BODY_BYTES ? null : parse(text, field);
    if (!valid(data)) return { ok: false, reason: "invalid" };
    const headers = {
      "content-type": "application/json",
      "cache-control": `max-age=${GDA_CACHE_SECONDS}`,
    };
    await store?.put(url, new Response(text, { headers })).catch(() => {});
    return { ok: true, data, cached: false };
  }

  return {
    gameBySlug: (slug) =>
      get(`/v1/games/slug/${encodeURIComponent(slug)}?view=display`, isGame, "data"),
    steamPrices: async (appId, region) =>
      STEAM_APP_ID.test(appId) && GDA_REGIONS.includes(region)
        ? get(`/v1/prices/steam/${appId}?region=${region}`, isSteamPrices)
        : { ok: false, reason: "invalid" },
  };
}
