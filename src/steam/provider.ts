import { OAUTH_JOURNEY_TTL_SECONDS } from "../oauth-journeys";
export type SteamGame = {
  appId: number;
  playtimeMinutes: number;
  playtime2wMinutes?: number | null;
  lastPlayedAt?: Date | null;
};

const OPENID = "https://steamcommunity.com/openid/login";
const OPENID_NS = "http://specs.openid.net/auth/2.0";
const IDENTIFIER_SELECT = `${OPENID_NS}/identifier_select`;
const OWNED_GAMES = "https://api.steampowered.com/IPlayerService/GetOwnedGames/v0001/";
const SIGNED_FIELDS = [
  "op_endpoint",
  "claimed_id",
  "identity",
  "return_to",
  "response_nonce",
  "assoc_handle",
];
const NONCE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z[\x21-\x7e]{0,100}$/;
export const MAX_STEAM_LIBRARY_SIZE = 10_000;
// At most 25 UTC hour buckets intersect any 24-hour interval.
export const STEAM_CALLS_PER_UTC_HOUR = 3_600;
const UPSTREAM_TIMEOUT_MS = 5_000;

export const STEAM_CALLBACK_PATH = "/auth/steam/callback";

export function isSteamId64(id: unknown): id is string {
  return (
    typeof id === "string" &&
    /^76[0-9]{15}$/.test(id) &&
    id >= "76561197960265729" &&
    id <= "76561202255233023"
  );
}

function returnTo(origin: string, state: string) {
  const url = new URL(STEAM_CALLBACK_PATH, origin);
  url.searchParams.set("state", state);
  return url.href;
}

export function steamLoginUrl(origin: string, state: string) {
  const url = new URL(OPENID);
  url.search = new URLSearchParams({
    "openid.ns": OPENID_NS,
    "openid.mode": "checkid_setup",
    "openid.claimed_id": IDENTIFIER_SELECT,
    "openid.identity": IDENTIFIER_SELECT,
    "openid.realm": new URL("/", origin).href,
    "openid.return_to": returnTo(origin, state),
  }).toString();
  return url.href;
}

export function parseSteamCallback(url: URL, origin: string, state: string, now = Date.now()) {
  if (url.origin !== origin || url.pathname !== STEAM_CALLBACK_PATH || url.search.length > 8_192)
    return null;
  const fields = new URLSearchParams();
  const seen = new Set<string>();
  for (const [key, value] of url.searchParams) {
    if (seen.has(key) || (key !== "state" && !key.startsWith("openid."))) return null;
    seen.add(key);
    if (key !== "state") fields.set(key, value);
  }
  if (!state || url.searchParams.get("state") !== state) return null;
  if (fields.get("openid.mode") === "cancel") return { kind: "cancel" } as const;
  const identity = fields.get("openid.identity");
  const steamId = /^https:\/\/steamcommunity\.com\/openid\/id\/(76[0-9]{15})$/.exec(
    identity ?? "",
  )?.[1];
  const nonce = fields.get("openid.response_nonce") ?? "";
  const time = Date.parse(nonce.slice(0, 20));
  const signed = fields.get("openid.signed")?.split(",") ?? [];
  if (
    fields.get("openid.ns") !== OPENID_NS ||
    fields.get("openid.mode") !== "id_res" ||
    fields.get("openid.op_endpoint") !== OPENID ||
    fields.get("openid.claimed_id") !== identity ||
    fields.get("openid.return_to") !== returnTo(origin, state) ||
    !isSteamId64(steamId) ||
    !NONCE_TIME.test(nonce) ||
    !Number.isFinite(time) ||
    new Date(time).toISOString().replace(".000Z", "Z") !== nonce.slice(0, 20) ||
    time > now + 60_000 ||
    time <= now - OAUTH_JOURNEY_TTL_SECONDS * 1_000 ||
    new Set(signed).size !== signed.length ||
    !SIGNED_FIELDS.every((field) => signed.includes(field) && fields.get(`openid.${field}`)) ||
    !fields.get("openid.sig")
  )
    return null;
  fields.set("openid.mode", "check_authentication");
  return { kind: "assertion", steamId, fields } as const;
}

// Fixed hosts, no redirects, no provider payload or exception text in logs.
async function steamText(
  url: string,
  options: RequestInit,
  cap: number,
  fetcher: typeof fetch,
  onRateLimit?: (retryAfter: string | null) => void,
): Promise<string | null> {
  const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  try {
    const response = await fetcher(url, { ...options, redirect: "manual", signal });
    if (response.status === 429) onRateLimit?.(response.headers.get("retry-after"));
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > cap) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    let text = "";
    let bytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return text + decoder.decode();
        bytes += chunk.value.byteLength;
        if (bytes > cap) return null;
        text += decoder.decode(chunk.value, { stream: true });
        signal.throwIfAborted();
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } catch {
    return null;
  }
}

export async function verifySteamAssertion(fields: URLSearchParams, fetcher = fetch) {
  const text = await steamText(OPENID, { method: "POST", body: fields }, 2_048, fetcher);
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  return (
    lines.filter((line) => line.startsWith("ns:")).length === 1 &&
    lines.includes(`ns:${OPENID_NS}`) &&
    lines.filter((line) => line.startsWith("is_valid:")).length === 1 &&
    lines.includes("is_valid:true")
  );
}

type LibraryResult =
  | { kind: "ok"; games: SteamGame[] }
  | { kind: "private" }
  | { kind: "rate-limited"; retryAfterSeconds: number }
  | { kind: "unavailable" };

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

function retrySeconds(header: string | null) {
  const seconds =
    header && /^\d+$/.test(header)
      ? Number(header)
      : Math.ceil((Date.parse(header ?? "") - Date.now()) / 1_000);
  return Math.min(86_400, Math.max(60, Number.isNaN(seconds) ? 600 : seconds));
}

export type PublicSteamResult<T> =
  | { kind: "ok"; value: T }
  | { kind: "rate-limited"; retryAfterSeconds: number }
  | { kind: "unavailable" };

async function steamPublicSummary<T>(
  url: URL,
  cap: number,
  parse: (document: unknown) => T | null,
  fetcher: typeof fetch,
): Promise<PublicSteamResult<T>> {
  let backoff: number | undefined;
  const text = await steamText(
    url.href,
    {
      headers: {
        accept: "application/json",
        "user-agent": "TogetherWeOwnCatalog/1.0 (+https://togetherweown.com/about)",
      },
    },
    cap,
    fetcher,
    (header) => {
      backoff = retrySeconds(header);
    },
  );
  if (backoff !== undefined) return { kind: "rate-limited", retryAfterSeconds: backoff };
  if (text !== null) {
    try {
      const value = parse(JSON.parse(text));
      if (value !== null) return { kind: "ok", value };
    } catch {
      return { kind: "unavailable" };
    }
  }
  return { kind: "unavailable" };
}

export async function fetchSteamCurrentPlayers(
  appId: number,
  fetcher = fetch,
): Promise<PublicSteamResult<number>> {
  if (!integer(appId, 1, 4_294_967_295)) return { kind: "unavailable" };
  const url = new URL("https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/");
  url.searchParams.set("appid", String(appId));
  return steamPublicSummary(
    url,
    16_384,
    (doc) => {
      if (!record(doc) || !record(doc.response) || doc.response.result !== 1) return null;
      return integer(doc.response.player_count, 0, 2_147_483_647)
        ? doc.response.player_count
        : null;
    },
    fetcher,
  );
}

export async function fetchSteamReviewSummary(
  appId: number,
  fetcher = fetch,
): Promise<PublicSteamResult<{ total: number; positive: number }>> {
  if (!integer(appId, 1, 4_294_967_295)) return { kind: "unavailable" };
  const url = new URL(`https://store.steampowered.com/appreviews/${appId}`);
  url.search = new URLSearchParams({
    json: "1",
    num_per_page: "0",
    purchase_type: "all",
    language: "all",
  }).toString();
  return steamPublicSummary(
    url,
    256 * 1024,
    (doc) => {
      if (!record(doc) || doc.success !== 1 || !record(doc.query_summary)) return null;
      const { total_reviews: total, total_positive: positive } = doc.query_summary;
      return integer(total, 0, 2_147_483_647) && integer(positive, 0, total)
        ? { total, positive }
        : null;
    },
    fetcher,
  );
}

export function steamGame(appId: unknown, playtimeMinutes: unknown): SteamGame | null {
  return integer(appId, 1, 4_294_967_295) && integer(playtimeMinutes, 0, 2_147_483_647)
    ? { appId, playtimeMinutes }
    : null;
}

export async function fetchSteamLibrary(
  steamId: string,
  key: string,
  fetcher = fetch,
): Promise<LibraryResult> {
  const url = new URL(OWNED_GAMES);
  url.search = new URLSearchParams({ steamid: steamId, include_played_free_games: "1" }).toString();
  let retryAfterSeconds: number | undefined;
  const text = await steamText(
    url.href,
    { headers: { "x-webapi-key": key } },
    4 * 1_024 * 1_024,
    fetcher,
    (header) => {
      retryAfterSeconds = retrySeconds(header);
    },
  );
  if (retryAfterSeconds !== undefined) return { kind: "rate-limited", retryAfterSeconds };
  if (text === null) return { kind: "unavailable" };
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { kind: "unavailable" };
  }
  if (!record(doc) || !record(doc.response)) return { kind: "unavailable" };
  const { game_count, games } = doc.response;
  if (Object.keys(doc.response).length === 0) return { kind: "private" };
  if (game_count === 0 && games === undefined) return { kind: "ok", games: [] };
  if (
    !integer(game_count, 0, MAX_STEAM_LIBRARY_SIZE) ||
    !Array.isArray(games) ||
    games.length !== game_count
  )
    return { kind: "unavailable" };
  const result = new Map<number, SteamGame>();
  for (const game of games) {
    if (!record(game)) return { kind: "unavailable" };
    const { appid, playtime_forever, playtime_2weeks, rtime_last_played } = game;
    const parsed = steamGame(appid, playtime_forever);
    if (
      !parsed ||
      (playtime_2weeks != null && !integer(playtime_2weeks, 0, 2_147_483_647)) ||
      (rtime_last_played != null && !integer(rtime_last_played, 0, 4_294_967_295)) ||
      result.has(parsed.appId)
    )
      return { kind: "unavailable" };
    result.set(parsed.appId, {
      ...parsed,
      playtime2wMinutes: playtime_2weeks ?? null,
      lastPlayedAt: rtime_last_played ? new Date(rtime_last_played * 1_000) : null,
    });
  }
  return { kind: "ok", games: [...result.values()] };
}
