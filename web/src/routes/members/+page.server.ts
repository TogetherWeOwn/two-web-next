import { error } from "@sveltejs/kit";
import { env } from "cloudflare:workers";
import type { PageServerLoad } from "./$types";
import { memberPageLoad, refuseMemberPage } from "#lib/server/member-page.ts";
import { dbFor } from "../../../../src/admin/db";
import {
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
    const directory = await readMembersDirectory(db, parseDirectorySelection(url.searchParams));
    setHeaders({ "cache-control": "private, no-store" });
    return { ...directory, viewerId: access.viewer.userId, appUrl: env.APP_URL };
  });
