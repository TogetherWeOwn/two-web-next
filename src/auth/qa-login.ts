import type { Env } from "../env";
import {
  probeUploadRefusal,
  publicRateLimitResponse,
  renderNotFoundDocument,
  unhandledEndpointError,
} from "../error-responses";
import { limitRequestBody } from "../http/body-limit";
import { issueLoginSession } from "../http/login-session";
import { brandedNotFoundFallback } from "../http/not-found";
import { decodeRoutePath } from "../http/path";
import { safeRequestId } from "../http/request-log";
import { storeForEnv } from "../http/session";
import { cachedNotFoundSuggestions } from "../not-found-suggestions";
import {
  QA_HEADER,
  type QaIdentity,
  qaEnabled,
  qaIdentity,
  qaTokenMatches,
  refundQaAttempt,
  takeQaAttempt,
} from "../qa";
import { AUTH_THROTTLE_PER_MINUTE, checkRequestThrottle, requestClientKey } from "../throttle";

export async function admitQaLogin(
  request: Request,
  env: Env,
  identity: string,
): Promise<QaIdentity | undefined> {
  if (!qaEnabled(env.APP_URL, env.QA_AUTH_TOKEN)) return;
  const fixture = qaIdentity(identity);
  if (!fixture) return;
  const presented = request.headers.get(QA_HEADER);
  const client = requestClientKey(request.headers);
  if (!presented || !takeQaAttempt(client)) return;
  if (!(await qaTokenMatches(env.QA_AUTH_TOKEN, presented))) return;
  refundQaAttempt(client);
  return fixture;
}

export function qaSession(fixture: QaIdentity) {
  return {
    userId: fixture.discordId,
    username: fixture.username,
    avatar: null,
    member: true,
    moderator: fixture.moderator,
  };
}

export async function fetchKitQaLogin(
  request: Request,
  env: Env,
  identity: string,
  requestId?: string,
): Promise<Response> {
  const id = safeRequestId(requestId);
  const headers = new Headers();
  try {
    const fixture = await admitQaLogin(request, env, identity);
    if (!fixture) {
      const path = decodeRoutePath(new URL(request.url).pathname);
      return await brandedNotFoundFallback(request, async () =>
        renderNotFoundDocument(await cachedNotFoundSuggestions(env, path)),
      );
    }
    const body = await limitRequestBody(request, "action");
    if (!body.ok) return await probeUploadRefusal(request, body.status, id);
    const verdict = await checkRequestThrottle(request, env, "qa-login", AUTH_THROTTLE_PER_MINUTE);
    if (verdict.limited) return await publicRateLimitResponse(request, id, verdict.retryAfter);
    await issueLoginSession(
      {
        request: body.request,
        env,
        requestId: id,
        appendCookie: (line) => headers.append("set-cookie", line),
      },
      await storeForEnv(env),
      qaSession(fixture),
    );
    return new Response(null, { status: 204, headers });
  } catch (err) {
    return unhandledEndpointError(err, request, "/auth/qa/:identity", id, headers);
  }
}
