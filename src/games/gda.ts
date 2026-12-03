import type { Env } from "../env";

// Read-only client for the Game Data API (TogetherWeOwn/game-data-api). TWO web
// is an ordinary keyed customer: no code imports and no shared database. Types
// are hand-written from the fields TWO web reads in GDA's published OpenAPI 3.1
// contract (`GET /v1/openapi.json`); re-check them when its `info.version` moves.
// No edge cache: GDA marks every response `no-store`, and a cached hit would
// skip its per-request key revocation check.
export const GDA_CONTRACT_VERSION = "0.1.0";
export const GDA_TIMEOUT_MS = 1_500;
const MAX_BODY_BYTES = 256 * 1024;
const STEAM_APP_ID = /^[1-9][0-9]{0,9}$/;

export const GDA_REGIONS = ["us", "gb", "de", "jp", "br", "ca"] as const;
export type GdaRegion = (typeof GDA_REGIONS)[number];
const STATUSES = ["priced", "no_price", "unavailable", "stale"] as const;

type GdaMetadata = { first_release_date?: number | null; genres?: string[]; platforms?: string[] };
export type GdaGame = {
  id: string;
  slug: string;
  external_ids: Partial<Record<string, string[]>>;
  display?: { name?: string; metadata?: GdaMetadata | null };
};
type GdaAmount = { currency: string; exponent: number; initialMinor: number; finalMinor: number };
type GdaChecked = { region: GdaRegion; checkedAt?: string };
export type GdaPrice = GdaChecked &
  (
    | { status: "priced"; price: GdaAmount }
    | { status: Exclude<(typeof STATUSES)[number], "priced">; price: null }
  );
export type GdaSteamPrices = { store: "steam"; productId: string; prices: GdaPrice[] };

type Transport = "timeout" | "network" | "invalid";
type Http = "moved" | "not_found" | "unauthorized" | "limited" | "upstream";
export type GdaFailure = Transport | Http;
export type GdaResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: GdaFailure; status?: number };

export type GdaClient = {
  gameByIgdbId(igdbId: number): Promise<GdaResult<GdaGame>>;
  steamPrices(appId: string, region: GdaRegion): Promise<GdaResult<GdaSteamPrices>>;
};

type GdaEnv = Pick<Env, "GDA_ENABLED" | "GDA_API_URL" | "GDA_API_KEY">;
type Options = { fetcher?: typeof fetch; timeoutMs?: number };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown) =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const optional = (value: unknown, check: (value: unknown) => boolean) =>
  value === undefined || check(value);
const isMinor = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

// Checks every field the return type promises, and that the game is the one
// requested, so a malformed or mismatched 200 is `invalid`.
const isGameFor =
  (igdbId: number) =>
  (value: unknown): value is GdaGame => {
    if (!isObject(value) || typeof value.id !== "string" || typeof value.slug !== "string") {
      return false;
    }
    const ids = value.external_ids;
    if (!isObject(ids) || !Object.values(ids).every(isStrings)) return false;
    if (!(ids.igdb as string[] | undefined)?.includes(String(igdbId))) return false;
    const display = value.display === undefined ? {} : value.display;
    if (!isObject(display) || !optional(display.name, (name) => typeof name === "string")) {
      return false;
    }
    const meta = display.metadata ?? {};
    if (
      !isObject(meta) ||
      !optional(meta.genres, isStrings) ||
      !optional(meta.platforms, isStrings)
    ) {
      return false;
    }
    // Unix seconds that a Date can represent, so callers can format them safely.
    const release = meta.first_release_date;
    return (
      release == null || (Number.isSafeInteger(release) && Math.abs(release as number) <= 8.64e12)
    );
  };

const isAmount = (value: unknown) =>
  isObject(value) &&
  typeof value.currency === "string" &&
  /^[A-Z]{3}$/.test(value.currency) &&
  Number.isInteger(value.exponent) &&
  (value.exponent as number) >= 0 &&
  (value.exponent as number) <= 4 &&
  isMinor(value.initialMinor) &&
  isMinor(value.finalMinor);

const isPriceFor = (region: GdaRegion) => (value: unknown) =>
  isObject(value) &&
  value.region === region &&
  optional(value.checkedAt, (at) => typeof at === "string" && !Number.isNaN(Date.parse(at))) &&
  STATUSES.includes(value.status as GdaPrice["status"]) &&
  (value.status === "priced" ? isAmount(value.price) : value.price === null);

const isSteamPricesFor =
  (appId: string, region: GdaRegion) =>
  (value: unknown): value is GdaSteamPrices =>
    isObject(value) &&
    value.store === "steam" &&
    value.productId === appId &&
    Array.isArray(value.prices) &&
    value.prices.length === 1 &&
    value.prices.every(isPriceFor(region));

const FAILURES: Record<number, GdaFailure> = {
  401: "unauthorized",
  403: "unauthorized",
  404: "not_found",
  429: "limited",
};
const failure = (status: number): GdaFailure =>
  status >= 300 && status < 400 ? "moved" : (FAILURES[status] ?? "upstream");

// Counts bytes as they arrive; cancellation is started, never awaited.
async function readCapped(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    size += chunk.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Returns null, and so makes no request, unless `GDA_ENABLED` is exactly `true`
 * and both `GDA_API_URL` (https) and the `GDA_API_KEY` secret are set. Results
 * never throw, never carry the key, and settle within the timeout.
 */
export function gdaClient(env: GdaEnv, options: Options = {}): GdaClient | null {
  if (env.GDA_ENABLED !== "true" || !env.GDA_API_KEY || !env.GDA_API_URL) return null;
  const base = URL.parse(env.GDA_API_URL);
  if (!base || base.protocol !== "https:") return null;
  const origin = base.href;
  const authorization = `Bearer ${env.GDA_API_KEY}`;
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? GDA_TIMEOUT_MS;

  async function request<T>(
    url: string,
    signal: AbortSignal,
    valid: (value: unknown) => value is T,
    field?: string,
  ): Promise<GdaResult<T>> {
    let text: string | null;
    try {
      const response = await fetcher(url, {
        headers: { authorization, accept: "application/json" },
        redirect: "manual",
        signal,
      });
      if (response.status !== 200) {
        response.body?.cancel().catch(() => {});
        return { ok: false, reason: failure(response.status), status: response.status };
      }
      text = await readCapped(response);
    } catch {
      // Runtime errors can carry request details. Surface only a fixed label.
      return { ok: false, reason: "network" };
    }
    try {
      const body: unknown = JSON.parse(text ?? "");
      const data = field ? (isObject(body) ? body[field] : null) : body;
      return valid(data) ? { ok: true, data } : { ok: false, reason: "invalid" };
    } catch {
      return { ok: false, reason: "invalid" };
    }
  }

  // One deadline bounds the caller's whole wait, even if the transport ignores the signal.
  function get<T>(path: string, valid: (value: unknown) => value is T, field?: string) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<GdaResult<T>>((resolve) => {
      timer = setTimeout(() => {
        resolve({ ok: false, reason: "timeout" });
        controller.abort();
      }, timeoutMs);
    });
    const url = new URL(path, origin).toString();
    return Promise.race([request(url, controller.signal, valid, field), deadline]).finally(() =>
      clearTimeout(timer),
    );
  }

  return {
    gameByIgdbId: async (igdbId) =>
      Number.isSafeInteger(igdbId) && igdbId > 0
        ? get(`/v1/games/external/igdb/${igdbId}?view=display`, isGameFor(igdbId), "data")
        : { ok: false, reason: "invalid" },
    steamPrices: async (appId, region) =>
      STEAM_APP_ID.test(appId) && GDA_REGIONS.includes(region)
        ? get(`/v1/prices/steam/${appId}?region=${region}`, isSteamPricesFor(appId, region))
        : { ok: false, reason: "invalid" },
  };
}
