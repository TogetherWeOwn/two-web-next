import { eq } from "drizzle-orm";
import { exceptionClass, alertRequestError } from "../alerts";
import { send } from "../bot/client-transport";
import type { Db } from "../db/index";
import { memberReadDb } from "../db/member-reads";
import { type ProfileRow, profiles } from "../db/schema";
import type { Env } from "../env";
import { BotTerminalError, BotTransportError } from "../jobs/types";
import { createDbProfileStore, type ProfileStore, writeProfile } from "./store";

declare const __TWO_WEB_1033_COMPAT__: boolean;
export class LeaderboardSyncPending extends Error {}
export const LEADERBOARD_SYNC_PENDING =
  "Your profile was saved. You do not need to save again. We couldn't confirm delivery to Discord. Updates normally arrive within about 10 minutes and can take longer.";

const canonicalSnowflake = (id: string): boolean =>
  /^[1-9][0-9]{16,19}$/.test(id) && (id.length < 20 || id <= "18446744073709551615");

export function leaderboardPreferenceMirror(env: Env) {
  if (typeof __TWO_WEB_1033_COMPAT__ !== "undefined" && __TWO_WEB_1033_COMPAT__) return undefined;
  const { BOT_ENDPOINT_URL: url, BOT_SHARED_SECRET: secret, BOT_KEY_ID: keyId } = env;
  if (env.LEADERBOARD_SYNC_ENABLED !== "1" || !url || !secret || !keyId) return undefined;
  return async (id: string, { key, optedOut }: NonNullable<ProfileRow["leaderboardSync"]>) => {
    if (!canonicalSnowflake(env.DISCORD_GUILD_ID) || !canonicalSnowflake(id))
      throw new BotTerminalError("A leaderboard preference needs canonical Discord IDs.");
    const answer = await send(
      { url, keyId, secret, timeoutSeconds: 2.5, fetchFn: fetch, strictReceipt: true },
      {
        action: "leaderboard_opt_out",
        guild_id: env.DISCORD_GUILD_ID,
        discord_id: id,
        opted_out: optedOut,
      },
      key,
    );
    if (!answer.ok) {
      const Refusal = answer.failure.retryable ? BotTransportError : BotTerminalError;
      throw new Refusal("Bot refused leaderboard preference");
    }
    // The bot keeps nothing for a server its database purged, so there is nothing to retry.
    if (answer.result.skipped === "guild_purged") {
      console.warn("Bot refused a leaderboard preference of a purged server.", {
        event: "leaderboard_opt_out.guild_purged",
      });
      return;
    }
    if (answer.result.opted_out !== optedOut)
      throw new BotTerminalError("bot answered with a mismatched leaderboard preference");
  };
}

function intentFor(
  optedOut: boolean,
  expiresAt = Date.now() + 120_000,
): NonNullable<ProfileRow["leaderboardSync"]> {
  return { optedOut, key: crypto.randomUUID(), expiresAt };
}

export function createMirroredProfileStore(
  connection: Db,
  mirror: NonNullable<ReturnType<typeof leaderboardPreferenceMirror>>,
  requestId?: string,
): ProfileStore {
  const db = memberReadDb(connection);
  const store = createDbProfileStore(connection);
  return {
    find: store.find,
    async save(id, attrs) {
      const optedOut = attrs.leaderboardOptOut;
      if (optedOut === undefined) return store.save(id, attrs);
      const lockedPreference = (tx: Pick<Db, "select">) =>
        tx
          .select({ optedOut: profiles.leaderboardOptOut, intent: profiles.leaderboardSync })
          .from(profiles)
          .where(eq(profiles.userId, id))
          .for("update")
          .then(([row]) => row);
      const storeIntent = (
        tx: Pick<Db, "update">,
        leaderboardSync: ProfileRow["leaderboardSync"],
      ) => tx.update(profiles).set({ leaderboardSync }).where(eq(profiles.userId, id));
      const pending = await db.transaction(async (tx) => {
        await tx.insert(profiles).values({ userId: id }).onConflictDoNothing();
        const previous = await lockedPreference(tx);
        const changed = previous?.optedOut !== optedOut;
        const prior = previous?.intent;
        const intent =
          prior && prior.expiresAt > Date.now() ? prior : changed ? intentFor(optedOut) : null;
        await writeProfile(tx, id, attrs);
        await storeIntent(tx, intent);
        return intent !== null;
      });
      if (!pending) return;

      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const delivery = await db.transaction(async (tx) => {
            const row = await lockedPreference(tx);
            if (!row?.intent) return "confirmed";
            const intent = row.intent;
            if (intent.parked || intent.expiresAt <= Date.now()) return "parked";
            try {
              await mirror(id, intent);
            } catch (error) {
              if (!(error instanceof BotTerminalError)) throw error;
              await storeIntent(tx, { ...intent, parked: true });
              alertRequestError(error, { method: "PATCH", route: "profiles.save", requestId });
              return "parked";
            }
            const next =
              row.optedOut === intent.optedOut ? null : intentFor(row.optedOut, intent.expiresAt);
            await storeIntent(tx, next);
            return next ? "pending" : "confirmed";
          });
          if (delivery === "confirmed") return;
          if (delivery === "parked") break;
        }
      } catch (error) {
        console.warn("Profile saved but leaderboard preference sync failed.", {
          exception: exceptionClass(error),
          request_id: requestId,
        });
      }
      throw new LeaderboardSyncPending(LEADERBOARD_SYNC_PENDING);
    },
  };
}
