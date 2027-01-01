import { drizzle } from "drizzle-orm/pg-proxy";
import { env } from "./member-data";

/** A bot database that names this guild and hides nobody. */
export const noHiddenMembers = (guildId = env.DISCORD_GUILD_ID) =>
  drizzle(async () => ({ rows: [{ guild_id: guildId, hides_revision: "1", member_id: null }] }));
