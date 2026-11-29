import { z } from "zod";

export const IGDB_BATCH_SIZE = 500;
const FETCH_TIMEOUT_MS = 5_000;
const gameId = z.number().int().min(1).max(2_147_483_647);
const pgText = z
  .string()
  .refine((value) => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value));
const names = z.array(z.object({ name: pgText.min(1).max(200) })).max(100);
const recordId = z.object({ id: gameId });
const metadata = z.object({
  name: pgText.trim().min(1).max(500),
  summary: pgText.max(25_000).optional(),
  cover: z.object({ image_id: z.string().regex(/^[a-z0-9]{1,32}$/) }).optional(),
  platforms: names.optional(),
  genres: names.optional(),
  first_release_date: z.number().int().min(-62_135_596_800).max(253_402_300_799).optional(),
});
const upstreamGames = z.tuple([
  z.object({ name: z.literal("catalog"), result: z.array(z.unknown()).max(IGDB_BATCH_SIZE) }),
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

  async function json(response: Response): Promise<unknown> {
    try {
      return await response.json();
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
      if (response.status === 429) return { retryAfter: response.headers.get("retry-after") };
      if (!response.ok) throw new Error(`Twitch token request failed (${response.status})`);
      const parsed = appToken.safeParse(await json(response));
      if (!parsed.success) throw new Error("Invalid Twitch token response");
      token = {
        value: parsed.data.access_token,
        expires: Date.now() + Math.max(0, parsed.data.expires_in - 60) * 1_000,
      };
    }

    const response = await post(
      "https://api.igdb.com/v4/multiquery",
      `query games "catalog" { fields name,summary,cover.image_id,platforms.name,genres.name,first_release_date; where id = (${ids.join(",")}); limit ${ids.length}; };`,
      { "Client-ID": clientId, Authorization: `Bearer ${token.value}`, Accept: "application/json" },
    );
    if (response.status === 429) return { retryAfter: response.headers.get("retry-after") };
    if (response.status === 401) token = undefined;
    if (!response.ok) throw new Error(`IGDB multiquery failed (${response.status})`);
    const parsed = upstreamGames.safeParse(await json(response));
    if (!parsed.success) throw new Error("Invalid IGDB multiquery response");
    const remaining = new Set(ids);
    const games: IgdbGame[] = [];
    for (const row of parsed.data[0].result) {
      const id = recordId.safeParse(row);
      if (!id.success) continue;
      if (!remaining.delete(id.data.id)) throw new Error("Unexpected IGDB game identifier");
      const { data: game } = metadata.safeParse(row);
      if (!game) continue;
      games.push({
        igdb_id: id.data.id,
        name: game.name,
        summary: game.summary ?? null,
        cover_url: game.cover
          ? `https://images.igdb.com/igdb/image/upload/t_cover_big/${game.cover.image_id}.jpg`
          : null,
        platforms: game.platforms?.map(({ name }) => name) ?? [],
        genres: game.genres?.map(({ name }) => name) ?? [],
        release_date:
          game.first_release_date === undefined
            ? null
            : new Date(game.first_release_date * 1_000).toISOString().slice(0, 10),
      });
    }
    return { games };
  };
}
