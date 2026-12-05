import { sql as drizzleSql } from "drizzle-orm";
import type postgres from "postgres";
import { z } from "zod";
import type { Db } from "../db";
import { retrySeconds } from "../steam/provider";

// Flag-off cache for public game data from store providers, starting with
// Steam store fields. Game pages only read it; the jobs Worker refreshes due
// rows under the shared Steam budget (store-extras-job.ts). One atomic claim
// on `refresh_after` keeps overlapping runs to one upstream call per row.
// Prices and review summaries are owned elsewhere.

export type Sql = postgres.Sql;

// Request paths pass their Drizzle client: db.execute keeps the per-request
// statement timeout and read fence that dbFor installs on every query here.
export const viaDb = (db: Pick<Db, "execute">) =>
  ((strings: TemplateStringsArray, ...values: unknown[]) =>
    db.execute(drizzleSql(strings, ...values))) as unknown as Sql;
export type Fetcher = typeof fetch;
export type Defer = (task: Promise<unknown>) => void;
export type ExtrasEnv = {
  GAME_EXTRAS_ENABLED?: string;
};

const FETCH_TIMEOUT_MS = 5_000;
export const CLAIM_SECONDS = 60;
const STEAM_TTL_SECONDS = 24 * 3_600;
const STEAM_RETRY_SECONDS = 60 * 60;
const MAX_LINES = 40;
const MAX_LANGUAGES = 120;
export const MAX_DLC = 200;

export const gameExtrasEnabled = (env: ExtrasEnv) => env.GAME_EXTRAS_ENABLED === "true";

export class UpstreamError extends Error {}
// Stop calling the provider: an upstream 429 to publish, or a local gate under a published block.
export class RateLimitedError extends UpstreamError {
  constructor(
    readonly retryAfterSeconds: number,
    readonly upstream = true,
  ) {
    super(upstream ? "status 429" : "blocked");
  }
}
export class SteamStoreGateError extends Error {}
const open = async () => {};

export async function fetchJson(fetcher: Fetcher, url: string, init: RequestInit, cap: number) {
  let response: Response;
  try {
    response = await fetcher(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new UpstreamError("transport failed"); // Never surface network details.
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 429)
      throw new RateLimitedError(retrySeconds(response.headers.get("retry-after")));
    throw new UpstreamError(`status ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > cap) throw new UpstreamError("response too large");
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch (error) {
    throw error instanceof UpstreamError ? error : new UpstreamError("invalid JSON");
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Code-point clipping without NULs or lone surrogates, which jsonb rejects.
export const clip = (text: string, max: number) =>
  Array.from(text.replace(/[\0\p{Cs}]/gu, ""))
    .slice(0, max)
    .join("");

const ENTITY: Record<string, string> = { amp: "&", lt: "", gt: "", quot: '"', nbsp: " " };
ENTITY["#39"] = "'";

// Steam sends these fields as HTML. Store plain text with no angle brackets,
// so no render path ever trusts upstream markup.
function htmlLines(html: unknown): string[] {
  if (typeof html !== "string") return [];
  // Splitting on "<" removes every tag start; the text keeps no "<" at all.
  return html
    .slice(0, 20_000)
    .replace(/<br\s*\/?>|<\/?(?:li|p|ul|div|h[1-6])\b[^>]*>/gi, "\n")
    .split("<")
    .map((part, i) => (i === 0 ? part : part.slice(part.indexOf(">") + 1)))
    .join("")
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name: string) => ENTITY[name]!)
    .split("\n")
    .map((line) => clip(line.replace(/\s+/g, " ").trim(), 300))
    .filter((line) => line && !/^(minimum|recommended):?$/i.test(line))
    .slice(0, MAX_LINES);
}

const requirements = z
  .union([
    z.object({ minimum: z.unknown(), recommended: z.unknown() }).partial(),
    z.array(z.never()),
  ])
  .optional()
  .transform((value) => {
    const req = Array.isArray(value) || !value ? {} : value;
    const minimum = htmlLines(req.minimum);
    const recommended = htmlLines(req.recommended);
    return minimum.length || recommended.length ? { minimum, recommended } : null;
  });

function steamLanguages(html: unknown) {
  const text = typeof html === "string" ? html.slice(0, 20_000).split(/<br\s*\/?>/i)[0]! : "";
  const all: string[] = [];
  const audio: string[] = [];
  for (const part of text.split(",").slice(0, MAX_LANGUAGES)) {
    const name = clip(htmlLines(part).join(" ").replaceAll("*", "").trim(), 60);
    if (!name || all.includes(name)) continue;
    all.push(name);
    if (part.includes("*")) audio.push(name);
  }
  return { interface: all, audio };
}

const appData = z.object({
  platforms: z
    .object({ windows: z.boolean(), mac: z.boolean(), linux: z.boolean() })
    .partial()
    .default({}),
  pc_requirements: requirements,
  mac_requirements: requirements,
  supported_languages: z.string().optional(),
  controller_support: z.enum(["full", "partial"]).optional(),
  categories: z
    .array(z.object({ id: z.number().int() }))
    .max(200)
    .optional(),
  achievements: z.object({ total: z.number().int().min(0).max(100_000) }).optional(),
  dlc: z.array(z.number().int().min(1).max(4_294_967_295)).optional(),
  metacritic: z
    .object({
      score: z.number().int().min(0).max(100),
      url: z
        .string()
        .max(500)
        .regex(/^https:\/\/www\.metacritic\.com\/[\x21-\x7e]*$/)
        .optional(),
    })
    .optional(),
});
const DECK = { 1: "unsupported", 2: "playable", 3: "verified" } as const;
const deckReport = z.object({ results: z.object({ resolved_category: z.number().int() }) });

export type SteamStoreExtras = ReturnType<typeof steamExtras>;

function steamExtras(data: z.infer<typeof appData>, deck: string | null) {
  const category = new Set(data.categories?.map(({ id }) => id));
  return {
    platforms: {
      windows: data.platforms.windows ?? false,
      mac: data.platforms.mac ?? false,
      linux: data.platforms.linux ?? false,
    },
    pcRequirements: data.pc_requirements,
    macRequirements: data.mac_requirements,
    languages: steamLanguages(data.supported_languages),
    controller:
      data.controller_support ?? (category.has(28) ? "full" : category.has(18) ? "partial" : null),
    deck,
    achievements: data.achievements?.total ?? null,
    cloud: category.has(23),
    dlc: [...new Set(data.dlc)].slice(0, MAX_DLC),
    metacritic: data.metacritic
      ? { score: data.metacritic.score, url: data.metacritic.url ?? null }
      : null,
  };
}

/** Steam store extras for one app, or null when Steam has no store data for it. */
export async function fetchSteamStoreExtras(appId: number, fetcher: Fetcher = fetch, gate = open) {
  const store = "https://store.steampowered.com";
  await gate();
  const body = await fetchJson(
    fetcher,
    `${store}/api/appdetails?appids=${appId}&l=english`,
    {},
    2 << 20,
  );
  const entry = z
    .record(z.string(), z.object({ success: z.boolean(), data: z.unknown().optional() }))
    .safeParse(body);
  if (!entry.success) throw new UpstreamError("invalid appdetails");
  const app = entry.data[String(appId)];
  if (!app) throw new UpstreamError("invalid appdetails");
  if (!app.success) return null;
  const data = appData.safeParse(app.data);
  if (!data.success) throw new UpstreamError("invalid appdetails");
  // The Deck rating is optional: only the gate or a rate limit on the report fails the store fields.
  await gate();
  const deck = await fetchJson(
    fetcher,
    `${store}/saleaction/ajaxgetdeckappcompatibilityreport?nAppID=${appId}`,
    {},
    64 << 10,
  ).then(
    (report) => {
      const parsed = deckReport.safeParse(report);
      const category = parsed.success ? parsed.data.results.resolved_category : 0;
      return DECK[category as keyof typeof DECK] ?? null;
    },
    (error) => {
      if (error instanceof RateLimitedError) throw error;
      return null;
    },
  );
  return steamExtras(data.data, deck);
}

export function logFailure(source: string, error: unknown) {
  const reason = error instanceof UpstreamError ? error.message : "refresh failed";
  console.warn(JSON.stringify({ event: "game_extras_refresh_failed", source, reason }));
}

/**
 * Claims, fetches and stores one Steam app row. Cache and retry updates both need the original
 * lease. A rate limit or unavailable gate leaves the claim to lapse.
 */
export async function refreshSteamStoreExtras(
  sql: Sql,
  appId: number,
  fetcher: Fetcher = fetch,
  gate = open,
) {
  const [claim] = await sql`
    insert into game_steam_store_details (app_id, refresh_after)
    values (${appId}, now() + make_interval(secs => ${CLAIM_SECONDS}))
    on conflict (app_id) do update set refresh_after = excluded.refresh_after
    where game_steam_store_details.refresh_after <= now()
    returning refresh_after::text as lease`;
  if (!claim) return "lost_claim";
  try {
    const details = await fetchSteamStoreExtras(appId, fetcher, gate);
    const [written] = await sql`
      update game_steam_store_details
      set details = ${details === null ? null : JSON.stringify(details)}::text::jsonb, fetched_at = now(),
        refresh_after = now() + make_interval(secs => ${STEAM_TTL_SECONDS})
      where app_id = ${appId} and refresh_after = ${claim.lease}::timestamptz
      returning 1`;
    return written ? "written" : "lost_claim";
  } catch (error) {
    if (error instanceof RateLimitedError || error instanceof SteamStoreGateError) throw error;
    const [rescheduled] = await sql`
      update game_steam_store_details
      set refresh_after = now() + make_interval(secs => ${STEAM_RETRY_SECONDS})
      where app_id = ${appId} and refresh_after = ${claim.lease}::timestamptz
      returning 1`;
    return rescheduled ? "retryable_failure" : "lost_claim";
  }
}

export const background = (task: Promise<unknown>) =>
  task.catch((error) => logFailure("store", error));

/** Cached Steam extras for an app, never fetched on the request path. Null while the flag is off. */
export async function steamStoreExtras(
  sql: Sql,
  env: ExtrasEnv,
  appId: number,
): Promise<SteamStoreExtras | null> {
  if (!gameExtrasEnabled(env) || !Number.isSafeInteger(appId) || appId < 1 || appId > 4_294_967_295)
    return null;
  const [row] = await sql<{ details: SteamStoreExtras | null }[]>`
    select details from game_steam_store_details where app_id = ${appId}`;
  return row?.details ?? null;
}
