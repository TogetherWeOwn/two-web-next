import { Context } from "hono";
import { requestBodyLimit } from "../body-limit";
import type { Env } from "../env";
import { internalErrorHandler } from "../errors";
import { listAffiliatePrograms, patchAffiliateProgram } from "./affiliate-programs";
import { adminGuard } from "./guard";
import type { QueuePreviewVars } from "./queue-preview";

const index = "/admin/affiliate-programs";
const update = "/admin/affiliate-programs/:store";
const literalStorePath = /^\/admin\/affiliate-programs\/([A-Za-z0-9_-]+)$/;

// The endpoints run their own moderator and read-audit boundary.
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
const capAction = requestBodyLimit<QueuePreviewVars>("action");

// The dispatcher checked origin and path. The detached guard shares the
// response buffer, access audit and session renewal with Hono.
export async function fetchKitAffiliatePrograms(request: Request, env: Env, requestId: string) {
  const path = new URL(request.url).pathname;
  const read = path === index && (request.method === "GET" || request.method === "HEAD");
  const store = request.method === "PATCH" ? literalStorePath.exec(path)?.[1] : undefined;
  if (!read && !store) return new Response(null, { status: 404 });

  const c = new Context<QueuePreviewVars>(request, { env, path });
  c.set("requestId", requestId);
  try {
    const denied = await admitModerator(c, async () => {
      if (read) {
        await listAffiliatePrograms(c);
        return;
      }
      const overCap = await capAction(c, async () => {});
      c.res = overCap ?? (await patchAffiliateProgram(c, store));
    });
    return denied ?? c.res;
  } catch (error) {
    return internalErrorHandler(error, c, read ? index : update);
  }
}
