import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { memberPageLoad, refuseMemberPage } from "#lib/server/member-page.ts";
import { dbFor } from "../../../../src/admin/db";
import {
  readHiddenSnapshot,
  readHidesRevision,
  withBotHideReads,
} from "../../../../src/leaderboards/hidden";
import { refuseMemberRead } from "../../../../src/member-reads";
import {
  confirmDirectoryVisible,
  parseDirectorySelection,
  readMembersDirectory,
} from "../../../../src/members-directory.server";
import { memberPageAccess } from "../../../../src/profiles/kit";

export const csr = false;

export const load: PageServerLoad = ({ locals, url, cookies, setHeaders }) =>
  memberPageLoad("/members", locals.requestId, async () => {
    const session = { status: locals.status ?? "unknown", session: locals.session ?? null };
    const access = await memberPageAccess(session, url.href, env.SESSION_SECRET);
    if (access.kind !== "ok") refuseMemberPage(access, { cookies, setHeaders });
    const db = await dbFor({ env });
    if (!db) error(503, "Member data is temporarily unavailable.");
    const selection = parseDirectorySelection(url.searchParams);
    const directory = await withBotHideReads(env, async (bot) => {
      const { revision, hidden } = await readHiddenSnapshot(bot, env.DISCORD_GUILD_ID);
      const data = await readMembersDirectory(db, hidden, selection).catch(refuseMemberRead);
      const current = await readHidesRevision(bot, env.DISCORD_GUILD_ID).catch(refuseMemberRead);
      // A discarded read has already collected audit subjects. Refuse it and let the next request start fresh.
      if (current !== revision) refuseMemberRead();
      const ids = [...data.members.map((row) => row.id), ...data.newcomers.map((row) => row.id)];
      const visible = await confirmDirectoryVisible(db, ids).catch(refuseMemberRead);
      if (!visible) refuseMemberRead();
      return data;
    });
    if (!directory) error(503, "Member data is temporarily unavailable.");
    setHeaders({ "cache-control": "private, no-store" });
    return { ...directory, viewerId: access.viewer.userId, appUrl: env.APP_URL };
  });
