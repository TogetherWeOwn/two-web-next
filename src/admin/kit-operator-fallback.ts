import { requestContext } from "../http/context";
import type { Env } from "../env";
import { notFoundHandler } from "../errors";
import { decodeRouteParameter } from "../http/path";
import { adminGuard } from "./guard";
import { fetchKitQueuePreview } from "./kit-queue-preview";
import { submitQueueRedispatch } from "./kit-queue-redispatch";
import { KIT_ADMIN_OPS_ROUTES, KIT_QUEUE_PREVIEW_ROUTE, privateAdminResponse } from "./kit-serving";
import { fetchOpsOverrides } from "./ops-overrides-fetch";
import { queuePreviewAdmission, type QueuePreviewVars } from "./queue-preview";
import { QUEUE_REDISPATCH_PATH } from "./queue-redispatch";
import { fetchSourceEvidence, SOURCE_EVIDENCE_REFUSED_METHODS } from "./source-evidence";

const queueMount = "/admin/queue/*";
const admitMiss = adminGuard(undefined, queueMount);

async function queueMiss(request: Request, env: Env, path: string, requestId: string) {
  const c = requestContext<QueuePreviewVars>(request, { env, path });
  c.set("requestId", requestId);
  const refused = await queuePreviewAdmission(c, async () => {
    const denied = await admitMiss(c, async () => {
      const miss = await notFoundHandler(c);
      if (!c.finalized) c.res = miss;
    });
    if (denied) c.res = denied;
  });
  return privateAdminResponse(request, refused ?? c.res);
}

export function operatorFallback(request: Request, env: Env, path: string, id: string) {
  const method = request.method === "HEAD" ? "GET" : request.method;
  if (KIT_ADMIN_OPS_ROUTES.some((route) => route.path === path && route.method === method)) {
    return {
      path,
      flag: undefined,
      respond: async () => {
        const response = await fetchOpsOverrides(request, env, id);
        if (!response) throw new Error("Unrecognized ops override method");
        return response;
      },
    };
  }
  if (!/^\/admin\/queue(?:\/|$)/.test(path)) return;
  const raw = new URL(request.url).pathname;
  if (
    /^\/admin\/queue\/source-evidence\/[^/]+$/.test(path) &&
    (method === "GET" || SOURCE_EVIDENCE_REFUSED_METHODS.includes(method))
  ) {
    const selector = decodeRouteParameter(raw.slice(raw.lastIndexOf("/") + 1));
    return {
      path: "/admin/queue/source-evidence/:id",
      flag: env.KIT_ROUTE_ADMIN_SOURCE_EVIDENCE,
      respond: () => fetchSourceEvidence(request, env, selector, id),
    };
  }
  const action = /^\/admin\/queue\/failed\/[^/]+\/(preview|redispatch)$/.exec(path)?.[1];
  if (action) {
    const selector = decodeRouteParameter(raw.split("/")[4] ?? "");
    if (action === "redispatch" && request.method === "POST") {
      return {
        path: "/admin" + QUEUE_REDISPATCH_PATH,
        flag: env.KIT_ROUTE_ADMIN_QUEUE_REDISPATCH,
        respond: () => submitQueueRedispatch(request, env, selector, id),
      };
    }
    if (action === "preview") {
      return {
        path: KIT_QUEUE_PREVIEW_ROUTE.path,
        flag: env.KIT_ROUTE_ADMIN_QUEUE_PREVIEW,
        respond: async () =>
          privateAdminResponse(request, await fetchKitQueuePreview(request, env, selector, id)),
      };
    }
  }
  return {
    path: queueMount,
    flag: path.endsWith("/redispatch")
      ? env.KIT_ROUTE_ADMIN_QUEUE_REDISPATCH
      : env.KIT_ROUTE_ADMIN_QUEUE_PREVIEW,
    respond: () => queueMiss(request, env, path, id),
  };
}
