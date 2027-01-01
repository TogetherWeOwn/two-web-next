import postgres from "postgres";
import { readResponseBytes } from "../lib/response-body.mjs";
import {
  closeClient,
  databaseOptions,
  installPerRequestStatementBound,
} from "../src/db/connection";
import { GATE_HEADER, GATE_MAX_BODY_BYTES, HIDES_APPLIED } from "../src/leaderboards/gate";

type GateEnv = {
  ORIGIN: Fetcher;
  BOT_DB: { connectionString: string };
  DISCORD_GUILD_ID: string;
};

const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Leaderboard unavailable</title></head><body><main><h1>The leaderboard is unavailable right now</h1><p>Please try again later.</p><p><a href="/">Back to the lobby</a></p></main></body></html>`;

const applied = ({ headers }: Response) =>
  Object.entries(HIDES_APPLIED).every(([name, value]) => headers.get(name) === value);

/**
 * Whether the bot's migration 0511 has not run yet. Its commit takes away the table
 * that older bots rank from, so the same commit closes the older boards of both
 * services. Nothing turns this true again: 0511 leaves a view, not a table, under
 * that name. Read in a transaction, which keeps it out of Hyperdrive's cache, and
 * never from a replica, which may lag behind that commit.
 */
async function before0511(env: GateEnv): Promise<boolean> {
  const bot = installPerRequestStatementBound(
    postgres(env.BOT_DB.connectionString, { ...databaseOptions, connect_timeout: 3 }),
  );
  try {
    const [row] = await bot.begin(
      (tx) => tx<{ waiting: boolean }[]>`
        select not pg_is_in_recovery()
          and exists (select from web_v1.contract_meta where guild_id = ${env.DISCORD_GUILD_ID})
          and exists (
            select from pg_class
            where relnamespace = (select oid from pg_namespace where nspname = 'public')
              and relname = 'member_leaderboard_opt_outs' and relkind = 'r'
          ) as waiting
      `,
    );
    return row?.waiting === true;
  } finally {
    await closeClient(bot, 0);
  }
}

/**
 * Stays in front of /leaderboards/members for good. Whichever app version
 * answers, a response without proof that every hide was applied is withheld, so
 * a rollback or a revert needs no extra step. Only until the bot's migration 0511
 * do older answers pass as before. Each is read to its end before that is asked, so
 * nothing the app looked up after that commit gets out. One too large or broken to read
 * is withheld. See docs/runbook.md, "Leaderboard gate".
 */
export default {
  async fetch(request: Request, env: GateEnv) {
    const response = await env.ORIGIN.fetch(request).catch(() => null);
    if (response && applied(response)) {
      const passed = new Response(response.body, response);
      passed.headers.set(GATE_HEADER, "passed");
      return passed;
    }
    const body =
      response && (await readResponseBytes(response, GATE_MAX_BODY_BYTES).catch(() => null));
    if (response && body && (await before0511(env).catch(() => false))) {
      const waiting = new Response(body.byteLength ? body : null, response);
      waiting.headers.set(GATE_HEADER, "waiting");
      waiting.headers.set("cache-control", "private, no-store");
      return waiting;
    }
    const headers = new Headers({
      "cache-control": "private, no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      [GATE_HEADER]: "withheld",
      "x-robots-tag": "noindex",
    });
    // The app replaces the viewer's session on page views. Without its cookie they are signed out.
    for (const cookie of response?.headers.getSetCookie() ?? []) {
      headers.append("set-cookie", cookie);
    }
    return new Response(page, { status: 503, headers });
  },
} satisfies ExportedHandler<GateEnv>;
