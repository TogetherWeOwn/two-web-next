import { requestContext } from "../http/context";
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
import { decodeRouteParameter, decodeRoutePath } from "../http/path";
import {
  serveModeratorWrite,
  serveProtectedRequest,
  type ProtectedRead,
} from "../http/protected-request";
import { dbFor } from "./db";

const index = "/admin/affiliate-programs";
export const AFFILIATE_PATCH_PATH = "/admin/affiliate-programs/:store";
const literalStorePath = /^\/admin\/affiliate-programs\/([A-Za-z0-9_-]+)$/;

export const KIT_AFFILIATE_PROGRAM_ROUTES = [
  { method: "GET", path: index, enabled: true, reads: "public" },
  {
    method: "PATCH",
    path: AFFILIATE_PATCH_PATH,
    enabled: true,
    reads: "public",
    dynamic: {
      id: "/admin/affiliate-programs/[store]",
      encoding: "decoded",
      matches: (decoded: string) => literalStorePath.test(decoded),
    },
  },
] as const;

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
  const raw = new URL(request.url).pathname;
  const path = decodeRoutePath(raw);
  const read = path === index && (request.method === "GET" || request.method === "HEAD");

  if (read)
    return serveProtectedRequest(request, env, requestId, path, "moderator", affiliateIndex(env));
  if (request.method !== "PATCH" || !affiliatePatchPath(path))
    return new Response(null, { status: 404 });
  const store = decodeRouteParameter(raw.slice(raw.lastIndexOf("/") + 1));
  return serveModeratorWrite(request, env, requestId, path, async (actor) => {
    const c = requestContext<AffiliateVars>(request, { env, path });
    c.set("requestId", requestId);
    c.set("adminActor", actor);
    try {
      const next = async () => {};
      return (
        (await capAffiliatePatch(c, next)) ??
        (await admitPatch(c, next, store)) ??
        (await throttleGuard(c, "admin-write", WRITE_THROTTLE_PER_MINUTE)) ??
        (await saveAffiliateProgram(c))
      );
    } catch (error) {
      return internalErrorHandler(error, c, AFFILIATE_PATCH_PATH);
    }
  });
}

export function affiliatePatchPath(path: string) {
  return /^\/admin\/affiliate-programs\/[^/]+$/.test(path);
}
