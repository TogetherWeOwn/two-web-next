import { Context, type Hono } from "hono";
import type { Env } from "./env";
import { requestBodyLimit } from "./body-limit";
import { ALERT_PROBE_HEADER, AlertProbeError, validProbeId } from "./alert-probe-error";
import {
  badRequest,
  internalErrorHandler,
  notFoundHandler,
  payloadTooLarge,
} from "./error-responses";
import { limitRequestBody } from "./http/body-limit";
import { safeRequestId } from "./http/request-log";
import { QA_HEADER, qaEnabled, qaTokenMatches, refundQaAttempt, takeQaAttempt } from "./qa";
import { AUTH_THROTTLE_PER_MINUTE, clientKey, throttle } from "./throttle";

type Web = { Bindings: Env };

export const KIT_ALERT_PROBE_ROUTE = {
  method: "POST",
  path: "/__probe/alert",
  enabled: true,
  reads: "public",
} as const;

const alertProbeThrottle = throttle("alert-probe", AUTH_THROTTLE_PER_MINUTE);

async function admitsAlertProbe(c: Context<Web>): Promise<boolean> {
  if (!qaEnabled(c.env.APP_URL, c.env.QA_AUTH_TOKEN)) return false;
  // Both renderers share the QA login attempt budget. A correct token refunds
  // its attempt. Exhaustion and a bad or missing token give the same 404.
  const presented = c.req.header(QA_HEADER) ?? "";
  const client = clientKey(c);
  if (presented && !takeQaAttempt(client)) return false;
  if (!(await qaTokenMatches(c.env.QA_AUTH_TOKEN, presented))) return false;
  if (presented) refundQaAttempt(client);
  return true;
}

async function enqueueAlertProbe(c: Context<Web>): Promise<Response> {
  if (!c.env.INTERNAL_ACTION_QUEUE) return c.json({ error: "probe_queue_unavailable" }, 503);
  const probeId = c.req.header(ALERT_PROBE_HEADER) ?? crypto.randomUUID();
  if (!validProbeId(probeId)) return c.json({ error: "invalid_probe_id" }, 400);
  const requestId = safeRequestId(c.get("requestId"));
  await c.env.INTERNAL_ACTION_QUEUE.send({ kind: "alert-probe", probeId, requestId });
  // Only an accepted job can produce the correlated synthetic request alert.
  throw new AlertProbeError(probeId);
}

export function registerAlertProbe(app: Hono<Web>): void {
  app.post(
    KIT_ALERT_PROBE_ROUTE.path,
    async (c, next) => ((await admitsAlertProbe(c)) ? next() : c.notFound()),
    requestBodyLimit("action"),
    alertProbeThrottle,
    enqueueAlertProbe,
  );
}

// The Kit dispatcher checks the host and same-origin policy and owns global
// headers and request logging. The endpoint owns QA, body and effect admission.
export async function fetchKitAlertProbe(request: Request, env: Env, requestId?: string) {
  const { method, path } = KIT_ALERT_PROBE_ROUTE;
  if (request.method !== method || new URL(request.url).pathname !== path)
    return new Response(null, { status: 404 });

  const c = new Context<Web>(request, { env, path });
  const id = safeRequestId(requestId);
  if (id !== undefined) c.set("requestId", id);
  try {
    if (!(await admitsAlertProbe(c))) return await notFoundHandler(c);
    const body = await limitRequestBody(request, "action");
    if (!body.ok) return await (body.status === 413 ? payloadTooLarge(c) : badRequest(c));
    const refusal = await alertProbeThrottle(c, async () => {});
    return refusal ?? (await enqueueAlertProbe(c));
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return internalErrorHandler(err, c, path);
  }
}
