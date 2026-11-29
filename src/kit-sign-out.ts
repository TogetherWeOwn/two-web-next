import { Context } from "hono";
import { signOut, signOutEverywhere } from "./auth/sign-out";
import type { Env } from "./env";
import { internalErrorHandler } from "./error-responses";
import { badRequest, payloadTooLarge } from "./errors";
import { limitRequestBody } from "./http/body-limit";
import { safeRequestId } from "./http/request-log";
import { storeForEnv } from "./http/session";
import { throttleGuard, WRITE_THROTTLE_PER_MINUTE } from "./throttle";

/**
 * Kit checks the host and origin before invoking this endpoint and owns
 * global security and request logging.
 */
export function fetchKitSignOut(
  request: Request,
  env: Env,
  requestId?: string,
): Promise<Response | null> {
  return fetchAdmittedSignOut(request, env, "/logout", signOut, requestId);
}

/**
 * Sign out everywhere after the same Kit host and origin admission.
 */
export function fetchKitSignOutEverywhere(
  request: Request,
  env: Env,
  requestId?: string,
): Promise<Response | null> {
  return fetchAdmittedSignOut(request, env, "/logout/everywhere", signOutEverywhere, requestId);
}

async function fetchAdmittedSignOut(
  request: Request,
  env: Env,
  pathname: string,
  respond: typeof signOut,
  requestId?: string,
): Promise<Response | null> {
  if (request.method !== "POST" || new URL(request.url).pathname !== pathname) return null;

  const c = new Context<{ Bindings: Env }>(request, { env, path: pathname });
  const id = safeRequestId(requestId);
  if (id !== undefined) {
    c.set("requestId", id);
    c.header("x-request-id", id);
  }
  try {
    // Neither logout uses form fields. Bound the upload before spending a hit.
    const body = await limitRequestBody(request, "action");
    if (!body.ok) return await (body.status === 413 ? payloadTooLarge(c) : badRequest(c));
    c.req.raw = body.request;
    // Switching endpoints or renderers uses the same per-client budget.
    const limited = await throttleGuard(c, "logout", WRITE_THROTTLE_PER_MINUTE);
    if (limited) return limited;

    return await respond(c, () => storeForEnv(env));
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return internalErrorHandler(err, c, pathname);
  }
}
