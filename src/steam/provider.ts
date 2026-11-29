import { OAUTH_JOURNEY_TTL_SECONDS } from "../oauth-journeys";
export type SteamGame = { appId: number; playtimeMinutes: number };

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
const MAX_LIBRARY_SIZE = 10_000;
const UPSTREAM_TIMEOUT_MS = 5_000;

export const STEAM_CALLBACK_PATH = "/auth/steam/callback";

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
    !steamId ||
    steamId < "76561197960265729" ||
    steamId > "76561202255233023" ||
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
): Promise<string | null> {
  const signal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
  try {
    const response = await fetcher(url, { ...options, redirect: "manual", signal });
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
  | { kind: "unavailable" };

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const integer = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

export async function fetchSteamLibrary(
  steamId: string,
  key: string,
  fetcher = fetch,
): Promise<LibraryResult> {
  const url = new URL(OWNED_GAMES);
  url.search = new URLSearchParams({ steamid: steamId, include_played_free_games: "1" }).toString();
  const text = await steamText(
    url.href,
    { headers: { "x-webapi-key": key } },
    4 * 1_024 * 1_024,
    fetcher,
  );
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
    !integer(game_count, 0, MAX_LIBRARY_SIZE) ||
    !Array.isArray(games) ||
    games.length !== game_count
  )
    return { kind: "unavailable" };
  const result = new Map<number, SteamGame>();
  for (const game of games) {
    if (!record(game)) return { kind: "unavailable" };
    const { appid, playtime_forever } = game;
    if (
      !integer(appid, 1, 4_294_967_295) ||
      !integer(playtime_forever, 0, 2_147_483_647) ||
      result.has(appid)
    )
      return { kind: "unavailable" };
    result.set(appid, { appId: appid, playtimeMinutes: playtime_forever });
  }
  return { kind: "ok", games: [...result.values()] };
}
