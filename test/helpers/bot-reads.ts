import { drizzle } from "drizzle-orm/pg-proxy";

/** A bot database that names this guild and hides nobody. */
export const noHiddenMembers = (guildId = "326474832151838730") =>
  drizzle(async () => ({ rows: [{ guild_id: guildId, member_id: null }] }));
