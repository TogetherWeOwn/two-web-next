import { signOut, type SignOutPath } from "./auth/sign-out";
import type { Env } from "./env";
import {
  probeUploadRefusal,
  publicRateLimitResponse,
  unhandledEndpointError,
} from "./error-responses";
import { limitRequestBody } from "./http/body-limit";
import { decodeRoutePath } from "./http/path";
import { safeRequestId } from "./http/request-log";
import { storeForEnv } from "./http/session";
import { checkRequestThrottle, WRITE_THROTTLE_PER_MINUTE } from "./throttle";

export function fetchKitSignOut(
  request: Request,
  env: Env,
  requestId?: string,
): Promise<Response | null> {
  return fetchAdmittedSignOut(request, env, "/logout", requestId);
}

export function fetchKitSignOutEverywhere(
  request: Request,
  env: Env,
  requestId?: string,
): Promise<Response | null> {
  return fetchAdmittedSignOut(request, env, "/logout/everywhere", requestId);
}

async function fetchAdmittedSignOut(
  request: Request,
  env: Env,
  pathname: SignOutPath,
  requestId?: string,
): Promise<Response | null> {
  if (request.method !== "POST" || decodeRoutePath(new URL(request.url).pathname) !== pathname)
    return null;

  const id = safeRequestId(requestId);
  async function serve() {
    const body = await limitRequestBody(request, "action");
    if (!body.ok) return probeUploadRefusal(request, body.status, id);
    const verdict = await checkRequestThrottle(request, env, "logout", WRITE_THROTTLE_PER_MINUTE);
    if (verdict.limited) return publicRateLimitResponse(request, id, verdict.retryAfter);
    return signOut(body.request, env, () => storeForEnv(env), pathname, id);
  }

  const response = await serve().catch((err: unknown) =>
    unhandledEndpointError(err, request, pathname, id),
  );
  if (id !== undefined) response.headers.set("x-request-id", id);
  return response;
}
