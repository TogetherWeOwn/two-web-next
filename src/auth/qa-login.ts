import { Context } from "hono";
import type { Env } from "../env";
import { internalErrorHandler, notFoundHandler } from "../error-responses";
import { badRequest, payloadTooLarge } from "../errors";
import { limitRequestBody } from "../http/body-limit";
import { safeRequestId } from "../http/request-log";
import {
  QA_HEADER,
  type QaIdentity,
  qaEnabled,
  qaIdentity,
  qaTokenMatches,
  refundQaAttempt,
  takeQaAttempt,
} from "../qa";
import { AUTH_THROTTLE_PER_MINUTE, clientKey, throttleGuard } from "../throttle";
import type { AuthHooks } from "./routes";
import { authHooks } from "./session-hooks";

type Ctx = Context<{ Bindings: Env }>;

// The token gate runs before reading the upload or charging the shared login
// throttle. A matching token refunds its guess attempt even if the upload fails.
export async function admitQaLogin(c: Ctx, identity: string): Promise<QaIdentity | undefined> {
  if (!qaEnabled(c.env.APP_URL, c.env.QA_AUTH_TOKEN)) return;
  const fixture = qaIdentity(identity);
  if (!fixture) return;
  const presented = c.req.header(QA_HEADER);
  const client = clientKey(c);
  if (!presented || !takeQaAttempt(client)) return;
  if (!(await qaTokenMatches(c.env.QA_AUTH_TOKEN, presented))) return;
  refundQaAttempt(client);
  return fixture;
}

export async function issueQaLogin(
  c: Ctx,
  fixture: QaIdentity,
  hooks: AuthHooks,
): Promise<Response> {
  const store = await hooks.storeFor(c);
  await hooks.issueSession(c, store, {
    userId: fixture.discordId,
    username: fixture.username,
    avatar: null,
    member: true,
    moderator: fixture.moderator,
  });
  return c.body(null, 204);
}

// Kit's dispatcher checks the method, literal path, host and origin before resolve.
export async function fetchKitQaLogin(
  request: Request,
  env: Env,
  identity: string,
  requestId?: string,
): Promise<Response> {
  const c = new Context<{ Bindings: Env }>(request, {
    env,
    path: new URL(request.url).pathname,
  });
  const id = safeRequestId(requestId);
  if (id !== undefined) c.set("requestId", id);
  try {
    const fixture = await admitQaLogin(c, identity);
    if (!fixture) return await notFoundHandler(c);
    // The endpoint uses no body fields. A failed upload never charges the throttle.
    const body = await limitRequestBody(request, "action");
    if (!body.ok) return await (body.status === 413 ? payloadTooLarge(c) : badRequest(c));
    const limited = await throttleGuard(c, "qa-login", AUTH_THROTTLE_PER_MINUTE);
    if (limited) return limited;
    return await issueQaLogin(c, fixture, authHooks);
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    return internalErrorHandler(err, c, "/auth/qa/:identity");
  }
}
