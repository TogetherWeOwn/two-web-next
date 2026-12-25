import { Context } from "hono";
import type { Env } from "../env";
import { internalErrorHandler } from "../errors";
import { throttleGuard, WRITE_THROTTLE_PER_MINUTE } from "../throttle";
import {
  admitPatch,
  type AffiliateVars,
  capAffiliatePatch,
  readAffiliatePrograms,
  saveAffiliateProgram,
} from "./affiliate-programs";
import { serveProtectedRequest, type ProtectedRead } from "../http/protected-request";
import { dbFor } from "./db";
import { adminGuard } from "./guard";

const index = "/admin/affiliate-programs";
const update = "/admin/affiliate-programs/:store";
const literalStorePath = /^\/admin\/affiliate-programs\/([A-Za-z0-9_-]+)$/;

export const KIT_AFFILIATE_PROGRAM_ROUTES = [
  { method: "GET", path: index, enabled: true, reads: "public" },
  {
    method: "PATCH",
    path: update,
    enabled: true,
    reads: "public",
    dynamic: {
      id: "/admin/affiliate-programs/[store]",
      matches: (path: string) => literalStorePath.test(path),
    },
  },
] as const;

const admitModerator = adminGuard(undefined, index);

export function affiliateIndex(env: Env): ProtectedRead {
  const access: ProtectedRead["access"] = {
    resource: "store_affiliate_configs",
    action: "list",
    route: "admin.affiliate-programs.index",
  };
  return {
    access,
    async render() {
      const db = await dbFor({ env });
      if (!db) return Response.json({ error: "unavailable" }, { status: 503 });
      access.auditWithoutSubjects = true;
      return Response.json({ programs: await readAffiliatePrograms(db) });
    },
  };
}

export async function fetchKitAffiliatePrograms(request: Request, env: Env, requestId: string) {
  const path = new URL(request.url).pathname;
  const read = path === index && (request.method === "GET" || request.method === "HEAD");
  const store = request.method === "PATCH" ? literalStorePath.exec(path)?.[1] : undefined;
  if (read)
    return serveProtectedRequest(request, env, requestId, path, "moderator", affiliateIndex(env));
  if (!store) return new Response(null, { status: 404 });

  const c = new Context<AffiliateVars>(request, { env, path });
  c.set("requestId", requestId);
  try {
    const denied = await admitModerator(c, async () => {
      const next = async () => {};
      c.res =
        (await capAffiliatePatch(c, next)) ??
        (await admitPatch(c, next, store)) ??
        (await throttleGuard(c, "admin-write", WRITE_THROTTLE_PER_MINUTE)) ??
        (await saveAffiliateProgram(c));
    });
    return denied ?? c.res;
  } catch (error) {
    return internalErrorHandler(error, c, update);
  }
}
