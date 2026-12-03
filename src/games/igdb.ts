import { z } from "zod";
import {
  detailExtras,
  detailFields,
  type GameDetails,
  gameId,
  imageId,
  pgText,
  projectIgdbDetails,
} from "./igdb-details";

const FETCH_TIMEOUT_MS = 5_000;
const MAX_QUERY_RESULTS = 500;
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
// Expanded records vary in size. The byte and shape caps below remain hard
// limits, and oversized responses are split using the existing request budget.
export const IGDB_BATCH_SIZE = 20;
const MAX_TOKEN_BYTES = 16 * 1024;
// The deepest expansion is an age rating descriptor's type name.
const MAX_JSON_DEPTH = 9;
const MAX_JSON_CONTAINERS = 20_000;

// Bisection after an oversized catalog response: one bad record costs about
// 2*log2(batch) extra requests, paced under IGDB's four requests per second.
const MAX_CATALOG_REQUESTS = 12;
const SPLIT_PAUSE_MS = 250;

class ResponseTooLarge extends Error {
  constructor() {
    super("IGDB response exceeded the size limit");
  }
}

// An unread error body would otherwise stay open until the fetch deadline.
function discard(response: Response) {
  void response.body?.cancel().catch(() => {});
}

// Bound nesting and container count before JSON.parse allocates the tree.
function boundedJsonShape(text: string) {
  let depth = 0;
  let containers = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charCodeAt(index);
    if (inString) {
      if (char === 0x5c) index += 1;
      else if (char === 0x22) inString = false;
    } else if (char === 0x22) inString = true;
    else if (char === 0x5b || char === 0x7b) {
      depth += 1;
      containers += 1;
      if (depth > MAX_JSON_DEPTH) return false;
    } else if (char === 0x5d || char === 0x7d) depth -= 1;
  }
  if (containers > MAX_JSON_CONTAINERS) throw new ResponseTooLarge();
  return true;
}
const names = z.array(z.object({ name: pgText.min(1).max(200) })).max(100);
const recordId = z.object({ id: gameId });
const metadata = z.object({
  name: pgText.trim().min(1).max(500),
  summary: pgText.max(25_000).optional(),
  cover: z.object({ image_id: imageId }).optional(),
  platforms: names.optional(),
  genres: names.optional(),
  first_release_date: z.number().int().min(-62_135_596_800).max(253_402_300_799).optional(),
});
const upstreamGames = z.tuple([
  z.object({ name: z.literal("catalog"), result: z.array(z.unknown()).max(IGDB_BATCH_SIZE) }),
  z.object({ name: z.literal("times"), result: z.array(z.unknown()).max(MAX_QUERY_RESULTS) }),
  z.object({ name: z.literal("editions"), result: z.array(z.unknown()).max(MAX_QUERY_RESULTS) }),
  z.object({ name: z.literal("popularity"), result: z.array(z.unknown()).max(MAX_QUERY_RESULTS) }),
]);
const appToken = z.object({
  access_token: z.string().regex(/^[a-zA-Z0-9._~-]{1,512}$/),
  expires_in: z.number().int().positive(),
});

export type IgdbGame = {
  igdb_id: number;
  name: string;
  summary: string | null;
  cover_url: string | null;
  platforms: string[];
  genres: string[];
  release_date: string | null;
  details: GameDetails | null;
  steam_app_id: number | null;
};

export type IgdbBatch = { games: IgdbGame[] } | { retryAfter: string | null };

export function createIgdbClient(
  clientId: string,
  clientSecret: string,
  fetcher: typeof fetch = fetch,
) {
  let token: { value: string; expires: number } | undefined;

  async function post(url: string, body: BodyInit, headers?: HeadersInit) {
    try {
      return await fetcher(url, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        body,
        headers,
      });
    } catch {
      // Runtime errors can contain network details. Surface only a fixed label.
      throw new Error("IGDB transport failed");
    }
  }

  async function json(response: Response, maxBytes: number): Promise<unknown> {
    if (!response.body) throw new Error("IGDB returned invalid JSON");
    const reader = response.body.getReader();
    let complete = false;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    let text = "";
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) {
          complete = true;
          text += decoder.decode();
          break;
        }
        size += chunk.value.byteLength;
        if (size > maxBytes) throw new ResponseTooLarge();
        text += decoder.decode(chunk.value, { stream: true });
      }
    } catch (error) {
      if (error instanceof ResponseTooLarge) throw error;
      throw new Error("IGDB returned invalid JSON");
    } finally {
      // Stop the transfer on every early exit, including invalid UTF-8.
      if (!complete) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (!boundedJsonShape(text)) throw new Error("IGDB returned invalid JSON");
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("IGDB returned invalid JSON");
    }
  }

  return async (ids: readonly number[]): Promise<IgdbBatch> => {
    if (
      ids.length === 0 ||
      ids.length > IGDB_BATCH_SIZE ||
      !ids.every((id) => gameId.safeParse(id).success)
    )
      throw new Error("Invalid IGDB batch");

    if (!token || token.expires <= Date.now()) {
      const response = await post(
        "https://id.twitch.tv/oauth2/token",
        new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: "client_credentials",
        }),
      );
      if (!response.ok) discard(response);
      if (response.status === 429) return { retryAfter: response.headers.get("retry-after") };
      if (!response.ok) throw new Error(`Twitch token request failed (${response.status})`);
      const parsed = appToken.safeParse(await json(response, MAX_TOKEN_BYTES));
      if (!parsed.success) throw new Error("Invalid Twitch token response");
      token = {
        value: parsed.data.access_token,
        expires: Date.now() + Math.max(0, parsed.data.expires_in - 60) * 1_000,
      };
    }

    return await settle(ids, token.value, { left: MAX_CATALOG_REQUESTS });
  };

  // Split an oversized response so healthy IDs still settle. An ID whose own
  // response is oversized, or left over when the budget runs out, is reported
  // missing and the queue retries it the next day.
  async function settle(
    ids: readonly number[],
    bearer: string,
    budget: { left: number },
  ): Promise<IgdbBatch> {
    budget.left -= 1;
    try {
      return await catalog(ids, bearer);
    } catch (error) {
      if (!(error instanceof ResponseTooLarge)) throw error;
      if (ids.length === 1 || budget.left < 2) return { games: [] };
      const games: IgdbGame[] = [];
      for (const half of [ids.slice(0, ids.length >> 1), ids.slice(ids.length >> 1)]) {
        if (budget.left < 1) break;
        await new Promise((resolve) => setTimeout(resolve, SPLIT_PAUSE_MS));
        const batch = await settle(half, bearer, budget);
        if ("retryAfter" in batch) return batch;
        games.push(...batch.games);
      }
      return { games };
    }
  }

  async function catalog(ids: readonly number[], bearer: string): Promise<IgdbBatch> {
    const filter = ids.join(",");
    const response = await post(
      "https://api.igdb.com/v4/multiquery",
      `query games "catalog" { fields name,summary,cover.image_id,platforms.name,genres.name,first_release_date,${detailFields}; where id = (${filter}); limit ${ids.length}; };
query game_time_to_beats "times" { fields game_id,hastily,normally,completely,count; where game_id = (${filter}); limit ${MAX_QUERY_RESULTS}; };
query games "editions" { fields name,slug,version_parent,version_title; where version_parent = (${filter}); sort id asc; limit ${MAX_QUERY_RESULTS}; };
query popularity_primitives "popularity" { fields game_id,popularity_type,calculated_at,value; where game_id = (${filter}) & popularity_type = (1,2,3,4,5); sort calculated_at desc; limit ${MAX_QUERY_RESULTS}; };`,
      { "Client-ID": clientId, Authorization: `Bearer ${bearer}`, Accept: "application/json" },
    );
    if (!response.ok) discard(response);
    if (response.status === 429) return { retryAfter: response.headers.get("retry-after") };
    if (response.status === 401) token = undefined;
    if (!response.ok) throw new Error(`IGDB multiquery failed (${response.status})`);
    const parsed = upstreamGames.safeParse(await json(response, MAX_CATALOG_BYTES));
    if (!parsed.success) throw new Error("Invalid IGDB multiquery response");
    const [records, times, editions, popularity] = parsed.data;
    if (
      ids.length > 1 &&
      [editions, popularity].some((query) => query.result.length === MAX_QUERY_RESULTS)
    )
      throw new ResponseTooLarge();
    const extras = detailExtras(times.result, editions.result, popularity.result);
    const remaining = new Set(ids);
    const games: IgdbGame[] = [];
    for (const row of records.result) {
      const id = recordId.safeParse(row);
      if (!id.success) continue;
      if (!remaining.delete(id.data.id)) throw new Error("Unexpected IGDB game identifier");
      const { data: game } = metadata.safeParse(row);
      if (!game) continue;
      const projection = projectIgdbDetails(id.data.id, row, extras);
      games.push({
        igdb_id: id.data.id,
        name: game.name,
        summary: game.summary ?? null,
        cover_url: game.cover
          ? `https://images.igdb.com/igdb/image/upload/t_cover_big/${game.cover.image_id}.jpg`
          : null,
        platforms: game.platforms?.map(({ name }) => name) ?? [],
        genres: game.genres?.map(({ name }) => name) ?? [],
        details: projection?.details ?? null,
        steam_app_id: projection?.steamAppId ?? null,
        release_date:
          game.first_release_date === undefined
            ? null
            : new Date(game.first_release_date * 1_000).toISOString().slice(0, 10),
      });
    }
    return { games };
  }
}
