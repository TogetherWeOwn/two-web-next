import { requestContext } from "../http/context";
import { requestBodyLimit } from "../body-limit";
import type { Env } from "../env";
import { internalErrorHandler } from "../errors";
import { decodeRoutePath } from "../http/path";
import { crossOriginRefusal } from "../same-origin";
import { throttleGuard, WRITE_THROTTLE_PER_MINUTE } from "../throttle";
import { adminGuard } from "./guard";
import type { QueuePreviewVars } from "./queue-preview";
import {
  QUEUE_REDISPATCH_PATH,
  queueRedispatchAdmission,
  queueRedispatchInput,
  respondQueueRedispatch,
} from "./queue-redispatch";

const path = `/admin${QUEUE_REDISPATCH_PATH}`;
const literalPath = /^\/admin\/queue\/failed\/([A-Za-z0-9_-]+)\/redispatch$/;
const admitModerator = adminGuard();
const capAction = requestBodyLimit<QueuePreviewVars>("action");
const routes = [
  {
    method: "POST",
    path,
    enabled: true,
    reads: "public",
    dynamic: {
      id: "/admin/queue/failed/[id]/redispatch",
      encoding: "decoded",
      matches: (decoded: string) => literalPath.test(decoded),
    },
  },
] as const;

export function kitQueueRedispatchFamily(env: Env) {
  return {
    flag: "true",
    routes,
    crossOriginRefusal(request: Request, requestId: string) {
      const context = requestContext<QueuePreviewVars>(request, { env, path });
      context.set("requestId", requestId);
      return crossOriginRefusal(context);
    },
  };
}

export async function fetchKitQueueRedispatch(request: Request, env: Env, requestId: string) {
  const pathname = decodeRoutePath(new URL(request.url).pathname);
  const selector = literalPath.exec(pathname)?.[1];
  if (request.method !== "POST" || !selector) return new Response("404 Not Found", { status: 404 });

  return submitQueueRedispatch(request, env, selector, requestId);
}

export async function submitQueueRedispatch(
  request: Request,
  env: Env,
  selector: string,
  requestId: string,
) {
  const c = requestContext<QueuePreviewVars>(request, { env, path });
  c.set("requestId", requestId);
  const refused = await queueRedispatchAdmission(c, async () => {
    try {
      const denied = await admitModerator(c, async () => {
        const overCap = await capAction(c, async () => {});
        if (overCap) {
          c.res = overCap;
          return;
        }
        const id = queueRedispatchInput(c, selector);
        if (typeof id !== "number") return;

        const limited = await throttleGuard(c, "admin-write", WRITE_THROTTLE_PER_MINUTE);
        if (limited) c.res = limited;
        else await respondQueueRedispatch(c, id);
      });
      if (denied) c.res = denied;
    } catch (error) {
      c.res = await internalErrorHandler(error, c, path);
    }
  });
  return refused ?? c.res;
}
