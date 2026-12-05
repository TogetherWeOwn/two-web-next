import type { Context } from "hono";
import type { Ctx } from "../events/routes-shared";
import { safeRequestId } from "../request-log";
import { HotzoneBadSeasonPage, HotzoneSignalNotFoundPage } from "./pages";

// The reference is the validated id requestLog (Hono) or the Kit dispatcher
// put on x-request-id and the http.request line; anything else renders none.
export function refuseHotzone(
  c: Ctx,
  status: 400 | 404,
  requestId: unknown = (c as Context).get("requestId"),
): Response | Promise<Response> {
  c.header("cache-control", "no-store, private");
  if (c.req.method === "HEAD") {
    return c.body(null, status, { "content-type": "text/html; charset=UTF-8" });
  }
  const supportReference = safeRequestId(requestId);
  return c.html(
    status === 400 ? (
      <HotzoneBadSeasonPage supportReference={supportReference} />
    ) : (
      <HotzoneSignalNotFoundPage supportReference={supportReference} />
    ),
    status,
  );
}
