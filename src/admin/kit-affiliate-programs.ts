import { Context } from "hono";
import { requestBodyLimit } from "../body-limit";
import type { Env } from "../env";
import { internalErrorHandler } from "../errors";
import { throttleGuard, WRITE_THROTTLE_PER_MINUTE } from "../throttle";
import {
  listAffiliatePrograms,
  readAffiliatePatch,
  saveAffiliateProgram,
} from "./affiliate-programs";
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

const admitRead = adminGuard(undefined, index);
const admitWrite = adminGuard();
const capAction = requestBodyLimit<QueuePreviewVars>("action");

// The Admin dispatcher has already checked the literal origin and path.
// Share the detached moderator guard so the JSON read keeps its response
// buffer, audit policy and session renewal on the same boundary as Hono.
export async function fetchKitAffiliatePrograms(request: Request, env: Env, requestId: string) {
  const path = new URL(request.url).pathname;
  const read = path === index && (request.method === "GET" || request.method === "HEAD");
  const store = request.method === "PATCH" ? literalStorePath.exec(path)?.[1] : undefined;
  if (!read && !store) return new Response(null, { status: 404 });

  const c = new Context<QueuePreviewVars>(request, { env, path });
  c.set("requestId", requestId);
  try {
    if (read) {
      const denied = await admitRead(c, async () => {
        await listAffiliatePrograms(c);
      });
      return denied ?? c.res;
    }

    const denied = await admitWrite(c, async () => {
      const overCap = await capAction(c, async () => {});
      if (overCap) {
        c.res = overCap;
        return;
      }
      const input = await readAffiliatePatch(c, store);
      if (input instanceof Response) {
        c.res = input;
        return;
      }
      const limited = await throttleGuard(c, "admin-write", WRITE_THROTTLE_PER_MINUTE);
      c.res = limited ?? (await saveAffiliateProgram(c, input, c.get("adminActor").id));
    });
    return denied ?? c.res;
  } catch (error) {
    return internalErrorHandler(error, c, read ? index : update);
  }
}
