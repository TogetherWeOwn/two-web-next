import { z } from "zod";
import { readCappedBody } from "../csp-report-body";
import type { Env } from "../env";
import { fixtureOrigin } from "../fixture-origin";
import { steamSyncEnabled } from "../steam/sync";
import { type GameListKind, isGameListKind, isPriceAlert, type PriceAlert } from "./account-lists";
import { catalogBuildEnabled } from "./routes";

// POST /account/games: a member edits their own game wishlist or ignore list. Flag-off.
export const ACCOUNT_GAME_LIST_PATH = "/account/games";
const SAVED = "/profile#account-games";
const NOT_SAVED = "/profile?games=not-saved#account-games";
const MAX_BODY_BYTES = 512;

type Flag =
  | "ACCOUNT_GAME_LISTS_ENABLED"
  | "ACCOUNT_PRICE_ALERTS_ENABLED"
  | "IGDB_GAMES_ENABLED"
  | "STEAM_LINKING_ENABLED";
type Flags = Pick<Env, Flag>;
// Lists resolve catalog games and live on Kit /profile, which needs Steam linking.
// A build that forces the catalog off (1033 compat) keeps the lists off too.
export const accountGameListsEnabled = (env: Flags) =>
  catalogBuildEnabled() &&
  env.ACCOUNT_GAME_LISTS_ENABLED === "true" &&
  env.IGDB_GAMES_ENABLED === "true" &&
  steamSyncEnabled(env);

/** Price alerts sit on wishlist entries, so they also need the lists on. */
export const accountPriceAlertsEnabled = (env: Flags) =>
  accountGameListsEnabled(env) && env.ACCOUNT_PRICE_ALERTS_ENABLED === "true";

export function kitAccountGameListFamily(env: Flags) {
  return {
    flag: accountGameListsEnabled(env) ? "true" : undefined,
    routes: [{ method: "POST", path: ACCOUNT_GAME_LIST_PATH, enabled: true, reads: "public" }],
  } as const;
}

export type AccountGameListDeps = {
  /** Throttled session member id, or the HTTP status or throttle response to refuse with. */
  principal: () => Promise<string | number | Response>;
  find: (slug: string) => Promise<number | null>;
  set: (memberId: string, igdbId: number, list: GameListKind) => Promise<boolean>;
  /** Removal matches the caller's own entries, so a delisted game can still go. */
  remove: (memberId: string, slug: string) => Promise<void>;
  setAlert: (memberId: string, slug: string, alert: PriceAlert | null) => Promise<boolean>;
  changeEmail?: (memberId: string, address: string | null) => Promise<boolean>;
};

const emailAddress = z.email().max(254);
function reply(status: number, location?: string) {
  const headers = new Headers({ "cache-control": "private, no-store" });
  if (location) headers.set("location", location);
  return new Response(null, { status, headers });
}

/** Accept a bare slug, a /games/<slug> path or a same-site game URL. */
export function gameSlugFrom(value: string, origin: string): string | null {
  const raw = value.trim();
  if (raw.length > 200) return null;
  const path = raw.startsWith(`${origin}/`) ? raw.slice(origin.length) : raw;
  const slug = /^(?:\/games\/)?([a-z0-9]+(?:-[a-z0-9]+)*)\/?(?:[?#].*)?$/s.exec(path)?.[1];
  return slug && slug.length <= 55 ? slug : null;
}

/** Parse the alert fields: "off" clears; a USD price such as 9.99 needs a channel. */
export function priceAlertFrom(form: URLSearchParams): PriceAlert | null | undefined {
  const values = form.getAll("alert");
  const channels = form.getAll("channel");
  // Ambiguous or unknown fields refuse rather than silently change preferences.
  if (values.length !== 1 || channels.some((c) => c !== "email" && c !== "discord"))
    return undefined;
  const value = values[0]?.trim();
  if (value === "off") return null;
  const price = /^(\d{1,4})(?:\.(\d{1,2}))?$/.exec(value ?? "");
  if (!price) return undefined;
  const alert = {
    belowCents: Number(price[1]) * 100 + Number((price[2] ?? "").padEnd(2, "0")),
    email: channels.includes("email"),
    discord: channels.includes("discord"),
  };
  return isPriceAlert(alert) ? alert : undefined;
}

async function readForm(request: Request): Promise<URLSearchParams | null> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return null;
  // Streams at most MAX_BODY_BYTES wire bytes, with or without Content-Length.
  const body = await readCappedBody(request, MAX_BODY_BYTES);
  return body.truncated ? null : new URLSearchParams(body.text);
}

export async function handleAccountGameList(
  request: Request,
  env: Pick<Env, "APP_URL" | "SESSION_SECRET"> & Flags,
  deps: AccountGameListDeps,
): Promise<Response> {
  if (!accountGameListsEnabled(env)) return reply(404);
  const origin = env.APP_URL.replace(/\/$/, "");
  const url = new URL(request.url);
  if (
    url.origin !== origin ||
    url.pathname !== ACCOUNT_GAME_LIST_PATH ||
    (url.protocol !== "https:" && !fixtureOrigin(env.APP_URL))
  )
    return reply(404);
  if (request.method !== "POST") return reply(405);
  if (request.headers.get("origin") !== origin) return reply(403);
  try {
    const form = await readForm(request);
    const email = form?.size === 1 ? form.get("email") : null;
    if (form?.has("email") && !email) return reply(303, NOT_SAVED);
    const registering = email !== null && email !== "off";
    if (email !== null && (!accountPriceAlertsEnabled(env) || !deps.changeEmail)) return reply(404);
    const slug = gameSlugFrom(form?.get("game") ?? "", origin) ?? "";
    const isAlert = form?.has("alert") === true;
    if (isAlert && !accountPriceAlertsEnabled(env)) return reply(404);
    if (!env.SESSION_SECRET) return reply(503);
    const listValue = form?.get("list");
    const list = listValue === "none" ? null : isGameListKind(listValue) ? listValue : undefined;
    const alert = isAlert && form ? priceAlertFrom(form) : undefined;
    if (
      email === null
        ? (isAlert ? alert : list) === undefined || !slug
        : registering && !emailAddress.safeParse(email).success
    )
      return reply(303, NOT_SAVED);
    const memberId = await deps.principal();
    if (typeof memberId !== "string")
      return typeof memberId === "number" ? reply(memberId) : memberId;
    if (email !== null && deps.changeEmail) {
      const saved = await deps.changeEmail(memberId, registering ? email : null);
      return reply(
        303,
        saved ? (registering ? "/profile?games=email-sent#account-games" : SAVED) : NOT_SAVED,
      );
    }
    if (isAlert) {
      const saved = await deps.setAlert(memberId, slug, alert ?? null);
      return reply(303, saved ? SAVED : NOT_SAVED);
    }
    if (list === null) {
      await deps.remove(memberId, slug);
      return reply(303, SAVED);
    }
    const igdbId = await deps.find(slug);
    const saved = igdbId !== null && list !== undefined && (await deps.set(memberId, igdbId, list));
    return reply(303, saved ? SAVED : NOT_SAVED);
  } catch {
    console.warn("Account game list request failed");
    return reply(503);
  }
}
