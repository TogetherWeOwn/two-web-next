import type { Env } from "../env";

// Read-only client for the Game Data API (TogetherWeOwn/game-data-api). TWO web
// is an ordinary keyed customer: no code imports and no shared database. Types
// are hand-written from the fields TWO web reads in GDA's published OpenAPI 3.1
// contract (`GET /v1/openapi.json`); re-check them when its `info.version` moves.
export const GDA_CONTRACT_VERSION = "0.1.0";
export const GDA_TIMEOUT_MS = 1_500;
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
type Http = "moved" | "not_found" | "unauthorized" | "limited" | "upstream";
export type GdaFailure = Transport | Http;
export type GdaResult<T> =
  | { ok: true; data: T; cached: boolean }
  | { ok: false; reason: GdaFailure; status?: number };

export type GdaClient = {
  gameByIgdbId(igdbId: number): Promise<GdaResult<GdaGame>>;
  steamPrices(appId: string, region: GdaRegion): Promise<GdaResult<GdaSteamPrices>>;
};

type GdaEnv = Pick<Env, "GDA_ENABLED" | "GDA_API_URL" | "GDA_API_KEY">;
type GdaCache = Pick<Cache, "match" | "put">;
type Options = { fetcher?: typeof fetch; cache?: GdaCache | null; timeoutMs?: number };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown) =>
  value === undefined || (Array.isArray(value) && value.every((v) => typeof v === "string"));

// Checks every field callers read, so a malformed 200 is `invalid`, not a throw.
const isGame = (value: unknown): value is GdaGame => {
  if (!isObject(value) || typeof value.id !== "string" || !isObject(value.external_ids))
    return false;
  const display = value.display === undefined ? {} : value.display;
  if (!isObject(display) || !["string", "undefined"].includes(typeof display.name)) return false;
  const meta = display.metadata ?? {};
  if (!isObject(meta) || !strings(meta.genres) || !strings(meta.platforms)) return false;
  return meta.first_release_date == null || Number.isFinite(meta.first_release_date);
};

const isSteamPrices = (value: unknown): value is GdaSteamPrices =>
  isObject(value) &&
  Array.isArray(value.prices) &&
  value.prices.every(
    (entry) =>
      isObject(entry) &&
      typeof entry.region === "string" &&
      typeof entry.status === "string" &&
      (entry.price === null ||
        (isObject(entry.price) &&
          typeof entry.price.currency === "string" &&
          Number.isInteger(entry.price.exponent) &&
          Number.isInteger(entry.price.finalMinor))),
  );

const FAILURES: Record<number, GdaFailure> = {
  401: "unauthorized",
  403: "unauthorized",
  404: "not_found",
  429: "limited",
};
const failure = (status: number): GdaFailure =>
  status >= 300 && status < 400 ? "moved" : (FAILURES[status] ?? "upstream");

async function readCapped(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    size += chunk.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(chunk.value);
  }
  return new TextDecoder().decode(await new Blob(chunks).arrayBuffer());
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
  // Edge entries live in a named cache per public key id, so a rotated or revoked
  // key never reads another key's entries, and they never answer zone visitors.
  const keyId = /^gda_(?:test|live)_([a-z2-7]{16})/.exec(env.GDA_API_KEY)?.[1];
  const cache =
    options.cache !== undefined
      ? Promise.resolve(options.cache)
      : keyId && typeof caches !== "undefined"
        ? caches.open(`gda:${keyId}`).catch(() => null)
        : Promise.resolve(null);

  const parse = (text: string | null, field?: string): unknown => {
    try {
      const body: unknown = JSON.parse(text ?? "");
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
    const cached = hit && parse(await hit.text().catch(() => null), field);
    if (valid(cached)) return { ok: true, data: cached, cached: true };
    let text: string | null;
    let cacheControl: string;
    try {
      const response = await fetcher(url, {
        headers: { authorization, accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, reason: failure(response.status), status: response.status };
      }
      cacheControl = response.headers.get("cache-control") ?? "";
      text = await readCapped(response);
    } catch (error) {
      // Runtime errors can carry request details. Surface only a fixed label.
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return { ok: false, reason: timedOut ? "timeout" : "network" };
    }
    const data = parse(text, field);
    if (!valid(data)) return { ok: false, reason: "invalid" };
    // GDA marks responses `no-store` today; cache only what it explicitly allows.
    if (/max-age=[1-9]/.test(cacheControl) && !/no-store|private/.test(cacheControl)) {
      const headers = { "content-type": "application/json", "cache-control": cacheControl };
      await store?.put(url, new Response(text, { headers })).catch(() => {});
    }
    return { ok: true, data, cached: false };
  }

  return {
    gameByIgdbId: async (igdbId) =>
      Number.isSafeInteger(igdbId) && igdbId > 0
        ? get(`/v1/games/external/igdb/${igdbId}?view=display`, isGame, "data")
        : { ok: false, reason: "invalid" },
    steamPrices: async (appId, region) =>
      STEAM_APP_ID.test(appId) && GDA_REGIONS.includes(region)
        ? get(`/v1/prices/steam/${appId}?region=${region}`, isSteamPrices)
        : { ok: false, reason: "invalid" },
  };
}
