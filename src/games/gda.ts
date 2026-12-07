import { z } from "zod";
import type { Env } from "../env";
import { parseHttpDateMs } from "../http-date";

// Read-only client for the Game Data API (TogetherWeOwn/game-data-api). TWO web
// is an ordinary keyed customer: no code imports and no shared database. Types
// are hand-written from the fields TWO web reads in GDA's published OpenAPI 3.1
// contract (`GET /v1/openapi.json`); re-check them when its `info.version` moves.
// No edge cache: GDA marks every response `no-store`, and a cached hit would
// skip its per-request key revocation check.
export const GDA_CONTRACT_VERSION = "0.1.0";
export const GDA_TIMEOUT_MS = 1_500;
// `GET /v1/prices/{store}?ids=` takes at most this many distinct ids per call.
export const GDA_BATCH_MAX = 100;
export const GDA_HISTORY_LIMIT = 8;
const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_MS = 60_000;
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
type GdaAmount = {
  currency: string;
  exponent: number;
  initialMinor: number;
  finalMinor: number;
  discountPercent?: number | null;
};
type GdaLows = {
  currency: string;
  allTime: { finalMinor: number; since: string; sinceExact: boolean } | null;
};
type GdaChecked = { region: GdaRegion; checkedAt?: string; changedAt?: string };
export type GdaPrice = GdaChecked &
  (
    | { status: "priced"; price: GdaAmount; lows?: unknown }
    | { status: Exclude<(typeof STATUSES)[number], "priced">; price: null }
  );
export type GdaSteamPrices = { store: "steam"; productId: string; prices: GdaPrice[] };
type GdaHistoryChange = z.infer<typeof historyChange>;
// App id -> its prices, or null when GDA tracks no price for it in the region.
export type GdaSteamBatch = ReadonlyMap<string, GdaSteamPrices | null>;
type BatchItem = GdaSteamPrices | { store: "steam"; productId: string; prices: null };

type Transport = "timeout" | "network" | "invalid";
type Http = "moved" | "not_found" | "unauthorized" | "limited" | "upstream";
export type GdaFailure = Transport | Http;
export type GdaResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: GdaFailure; status?: number };

export type GdaClient = {
  gameByIgdbId(igdbId: number): Promise<GdaResult<GdaGame>>;
  steamPrices(appId: string, region: GdaRegion): Promise<GdaResult<GdaSteamPrices>>;
  steamUsHistory(appId: string, remainingMs: number): Promise<GdaResult<GdaHistoryChange[]>>;
  /** One metered call for 1 to GDA_BATCH_MAX distinct app ids; duplicates are dropped. */
  steamPricesBatch(appIds: readonly string[], region: GdaRegion): Promise<GdaResult<GdaSteamBatch>>;
};

type GdaEnv = Pick<Env, "GDA_ENABLED" | "GDA_API_URL" | "GDA_API_KEY">;
type Options = { fetcher?: typeof fetch; timeoutMs?: number; cooldown?: { until: number } };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown) =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const optional = (value: unknown, check: (value: unknown) => boolean) =>
  value === undefined || check(value);
const isMinor = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isDate = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
const timestamp = z.iso.datetime({ offset: true });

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
  isMinor(value.finalMinor) &&
  value.finalMinor <= value.initialMinor &&
  optional(
    value.discountPercent,
    (percent) => percent === null || (isMinor(percent) && percent <= 100),
  );

function isLows(value: unknown): value is GdaLows | null {
  if (value === null) return true;
  if (!isObject(value) || typeof value.currency !== "string") return false;
  const { allTime } = value;
  return (
    allTime === null ||
    (isObject(allTime) &&
      isMinor(allTime.finalMinor) &&
      isDate(allTime.since) &&
      typeof allTime.sinceExact === "boolean")
  );
}

export function gdaRecordedLow(entry: Extract<GdaPrice, { status: "priced" }>) {
  const { lows } = entry;
  return isLows(lows) && lows?.currency === entry.price.currency ? lows.allTime : null;
}

const isPriceFor = (region: GdaRegion) => (value: unknown) =>
  isObject(value) &&
  value.region === region &&
  optional(value.checkedAt, isDate) &&
  optional(value.changedAt, (at) => timestamp.safeParse(at).success) &&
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

const usPrice = z.object({
  currency: z.literal("USD"),
  exponent: z.literal(2),
  finalMinor: z.int().nonnegative(),
});
const historyChange = z
  .object({ observedAt: timestamp, provenance: z.object({ store: z.literal("steam") }) })
  .and(
    z.discriminatedUnion("status", [
      z.object({ status: z.literal("priced"), price: usPrice }),
      z.object({ status: z.enum(["no_price", "unavailable"]), price: z.null() }),
    ]),
  );
const historyPage = z.object({
  store: z.literal("steam"),
  productId: z.string(),
  region: z.literal("us"),
  next: z.int().nonnegative().nullable(),
  changes: z.array(historyChange).max(GDA_HISTORY_LIMIT),
});

const isUsHistoryFor =
  (appId: string) =>
  (value: unknown): value is { changes: GdaHistoryChange[] } => {
    const result = historyPage.safeParse(value);
    if (!result.success || result.data.productId !== appId) return false;
    // The contract is newest-first, with an exclusive timestamp cursor.
    let before = Infinity;
    for (const { observedAt } of result.data.changes) {
      const at = Date.parse(observedAt);
      if (!(at < before)) return false;
      before = at;
    }
    return true;
  };

// Ids are already distinct and valid, so every item must be the requested id, in
// order, and an unpriced one may only be `not_tracked`. A priced item carries no
// `error`, and a listing body (`next`) is not a batch.
const isSteamBatchFor =
  (appIds: string[], region: GdaRegion) =>
  (value: unknown): value is { items: BatchItem[] } => {
    if (!isObject(value) || value.store !== "steam" || value.region !== region || "next" in value) {
      return false;
    }
    const items = value.items;
    return (
      Array.isArray(items) &&
      items.length === appIds.length &&
      items.every((item, i) =>
        isObject(item) && item.prices === null
          ? item.store === "steam" && item.productId === appIds[i] && item.error === "not_tracked"
          : isObject(item) &&
            item.error === undefined &&
            isSteamPricesFor(appIds[i] as string, region)(item),
      )
    );
  };

const FAILURES: Record<number, GdaFailure> = {
  401: "unauthorized",
  403: "unauthorized",
  404: "not_found",
  429: "limited",
};
const failure = (status: number): GdaFailure =>
  status >= 300 && status < 400 ? "moved" : (FAILURES[status] ?? "upstream");

function cooldownDelayMs(header: string | null, now: number): number {
  if (!header) return DEFAULT_COOLDOWN_MS;
  const delay = /^\d+$/.test(header) ? Number(header) * 1_000 : parseHttpDateMs(header, now) - now;
  return delay > 0 ? Math.min(delay, MAX_COOLDOWN_MS) : DEFAULT_COOLDOWN_MS;
}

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
  const cooldown = options.cooldown;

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
        if (response.status === 429 && cooldown) {
          const now = Date.now();
          const until = now + cooldownDelayMs(response.headers.get("retry-after"), now);
          // A shorter concurrent 429 must leave a longer hold in place.
          cooldown.until = Math.max(cooldown.until, until);
        }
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
  async function get<T>(
    path: string,
    valid: (value: unknown) => value is T,
    field?: string,
    requestTimeoutMs = timeoutMs,
  ): Promise<GdaResult<T>> {
    if (cooldown?.until) {
      if (Date.now() < cooldown.until) return { ok: false, reason: "limited" };
      cooldown.until = 0;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<GdaResult<T>>((resolve) => {
      timer = setTimeout(() => {
        resolve({ ok: false, reason: "timeout" });
        controller.abort();
      }, requestTimeoutMs);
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
    steamUsHistory: async (appId, remainingMs) => {
      if (!STEAM_APP_ID.test(appId)) return { ok: false, reason: "invalid" };
      if (!(remainingMs >= 1)) return { ok: false, reason: "timeout" };
      const result = await get(
        `/v1/prices/steam/${appId}/history?region=us&limit=${GDA_HISTORY_LIMIT}`,
        isUsHistoryFor(appId),
        undefined,
        Math.min(timeoutMs, remainingMs),
      );
      return result.ok ? { ok: true, data: result.data.changes } : result;
    },
    steamPricesBatch: async (appIds, region) => {
      const ids = [...new Set(appIds)];
      if (
        ids.length === 0 ||
        ids.length > GDA_BATCH_MAX ||
        !ids.every((id) => STEAM_APP_ID.test(id)) ||
        !GDA_REGIONS.includes(region)
      ) {
        return { ok: false, reason: "invalid" };
      }
      const result = await get(
        `/v1/prices/steam?ids=${ids.join(",")}&region=${region}`,
        isSteamBatchFor(ids, region),
      );
      if (!result.ok) return result;
      const batch = new Map<string, GdaSteamPrices | null>();
      for (const item of result.data.items) {
        batch.set(item.productId, item.prices === null ? null : item);
      }
      return { ok: true, data: batch };
    },
  };
}
