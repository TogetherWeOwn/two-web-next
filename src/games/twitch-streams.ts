import { z } from "zod";
import {
  background,
  CLAIM_SECONDS,
  clip,
  type Defer,
  type ExtrasEnv,
  type Fetcher,
  fetchJson,
  gameExtrasEnabled,
  type Json,
  logFailure,
  type Sql,
  UpstreamError,
} from "./store-extras";

// Top live Twitch streams per catalog game, cached beside the Steam extras.
// The Twitch game resolves once through its IGDB id and stays on the row.

const TWITCH_TTL_SECONDS = 5 * 60;
export const MAX_STREAMS = 6;
type TwitchEnv = ExtrasEnv & { TWITCH_CLIENT_ID?: string; TWITCH_CLIENT_SECRET?: string };

const twitchToken = z.object({
  access_token: z.string().regex(/^[a-zA-Z0-9._~-]{1,512}$/),
  expires_in: z.number().int().positive(),
});
const twitchGames = z.object({
  data: z.array(z.object({ id: z.string().regex(/^[0-9]{1,20}$/) })).max(10),
});
const twitchStreams = z.object({
  data: z
    .array(
      z.object({
        user_login: z.string().regex(/^[a-zA-Z0-9_]{1,25}$/),
        user_name: z.string().max(100),
        title: z.string().max(1_000),
        viewer_count: z.number().int().min(0),
        started_at: z.iso.datetime().max(30),
        language: z.string().regex(/^[A-Za-z0-9-]{1,16}$/),
        thumbnail_url: z
          .string()
          .max(500)
          .regex(/^https:\/\/static-cdn\.jtvnw\.net\/[\x21-\x7e]*$/),
      }),
    )
    .max(MAX_STREAMS),
});
export type TwitchStream = {
  login: string;
  name: string;
  title: string;
  viewers: number;
  startedAt: string;
  language: string;
  thumbnailUrl: string;
};

let token: { key: string; value: string; expires: number } | undefined;

/** Resolves the Twitch game through its IGDB id when unknown, then reads the top live streams. */
export async function fetchTwitchStreams(
  env: Required<Pick<TwitchEnv, "TWITCH_CLIENT_ID" | "TWITCH_CLIENT_SECRET">>,
  igdbId: number,
  knownGameId: string | null,
  fetcher: Fetcher = fetch,
): Promise<{ gameId: string | null; streams: TwitchStream[] }> {
  const { TWITCH_CLIENT_ID: id, TWITCH_CLIENT_SECRET: secret } = env;
  const key = `${id}\n${secret}`;
  if (token?.key !== key || token.expires <= Date.now()) {
    const form = new URLSearchParams({
      client_id: id,
      client_secret: secret,
      grant_type: "client_credentials",
    });
    const parsed = twitchToken.safeParse(
      await fetchJson(
        fetcher,
        "https://id.twitch.tv/oauth2/token",
        { method: "POST", body: form },
        16 << 10,
      ),
    );
    if (!parsed.success) throw new UpstreamError("invalid Twitch token");
    token = {
      key,
      value: parsed.data.access_token,
      expires: Date.now() + (parsed.data.expires_in - 60) * 1_000,
    };
  }
  // Each refresh keeps its own bearer, and a 401 clears only that token.
  const bearer = token.value;
  const helix = async (path: string) => {
    const headers = { "Client-Id": id, Authorization: `Bearer ${bearer}` };
    try {
      return await fetchJson(
        fetcher,
        `https://api.twitch.tv/helix/${path}`,
        { headers },
        256 << 10,
      );
    } catch (error) {
      if (
        error instanceof UpstreamError &&
        error.message === "status 401" &&
        token?.value === bearer
      )
        token = undefined;
      throw error;
    }
  };
  let gameId = knownGameId;
  if (!gameId) {
    const games = twitchGames.safeParse(await helix(`games?igdb_id=${igdbId}`));
    if (!games.success) throw new UpstreamError("invalid Twitch games");
    gameId = games.data.data[0]?.id ?? null;
  }
  if (!gameId) return { gameId, streams: [] };
  const streams = twitchStreams.safeParse(
    await helix(`streams?game_id=${gameId}&type=live&first=${MAX_STREAMS}`),
  );
  if (!streams.success) throw new UpstreamError("invalid Twitch streams");
  return {
    gameId,
    streams: streams.data.data.map((s) => ({
      login: s.user_login,
      name: clip(s.user_name, 50),
      title: clip(s.title, 140),
      viewers: s.viewer_count,
      startedAt: s.started_at,
      language: s.language,
      thumbnailUrl: s.thumbnail_url,
    })),
  };
}

export async function refreshTwitchStreams(
  sql: Sql,
  env: TwitchEnv,
  igdbId: number,
  fetcher: Fetcher = fetch,
) {
  const { TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET } = env;
  if (!TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET) return false;
  const [claim] = await sql<{ twitch_game_id: string | null; lease: string }[]>`
    insert into game_twitch_streams (igdb_id, refresh_after)
    values (${igdbId}, now() + make_interval(secs => ${CLAIM_SECONDS}))
    on conflict (igdb_id) do update set refresh_after = excluded.refresh_after
    where game_twitch_streams.refresh_after <= now()
    returning twitch_game_id, refresh_after::text as lease`;
  if (!claim) return false;
  const creds = { TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET };
  try {
    const live = await fetchTwitchStreams(creds, igdbId, claim.twitch_game_id, fetcher);
    await sql`
      update game_twitch_streams
      set twitch_game_id = ${live.gameId}, streams = ${sql.json(live.streams as Json)}, fetched_at = now(),
        refresh_after = now() + make_interval(secs => ${TWITCH_TTL_SECONDS})
      where igdb_id = ${igdbId} and refresh_after = ${claim.lease}::timestamptz`;
  } catch (error) {
    logFailure("twitch", error);
    await sql`
      update game_twitch_streams
      set refresh_after = now() + make_interval(secs => ${TWITCH_TTL_SECONDS})
      where igdb_id = ${igdbId} and refresh_after = ${claim.lease}::timestamptz`;
  }
  return true;
}

/** Cached live streams for a catalog game. Schedules a refresh when missing or due. Null while the flag is off. */
export async function liveTwitchStreams(
  sql: Sql,
  env: TwitchEnv,
  igdbId: number,
  defer: Defer,
  fetcher: Fetcher = fetch,
): Promise<TwitchStream[] | null> {
  if (
    !gameExtrasEnabled(env) ||
    !Number.isSafeInteger(igdbId) ||
    igdbId < 1 ||
    igdbId > 2 ** 31 - 1
  )
    return null;
  const [row] = await sql<{ streams: TwitchStream[] | null; due: boolean }[]>`
    select streams, refresh_after <= now() as due
    from game_twitch_streams where igdb_id = ${igdbId}`;
  if (!row || row.due) defer(background(refreshTwitchStreams(sql, env, igdbId, fetcher)));
  return row?.streams ?? null;
}
