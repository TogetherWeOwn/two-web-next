import type { KitAdminActor } from "../admin/kit-guard";
import { exceptionClass } from "../alerts";
import type { Env } from "../env";
import { endpointFailure, forbiddenPageResponse, isFeedErrorPath } from "../error-responses";
import { kitAccessSink } from "../kit-access-sink";
import { memberReadResponse, type MemberRead } from "../member-reads";
import { loginBounceResponse } from "../return-journey";
import { SESSION_COOKIE } from "../session-cookie";
import { hashToken, SESSION_TTL_SECONDS } from "../sessions";
import { AUTH_STATUS_COOKIE } from "./auth-status";
import { readProtectedSession } from "./session";
import { signedCookieHeader } from "./signed-cookie";

export interface ProtectedRead {
  access: MemberRead;
  render: () => Promise<Response>;
}

export async function serveProtectedRequest(
  request: Request,
  env: Env,
  requestId: string,
  path: string,
  role: "moderator" | "member",
  target: ProtectedRead,
): Promise<Response> {
  const result = await authorize(request, env, requestId, path, role, target);
  return request.method === "HEAD" ? new Response(null, result) : result;
}

type ModeratorWrite = (actor: KitAdminActor) => Promise<Response>;

export async function serveModeratorWrite(
  request: Request,
  env: Env,
  requestId: string,
  path: string,
  submit: ModeratorWrite,
): Promise<Response> {
  if (request.method !== "POST" && request.method !== "PATCH")
    return new Response(null, { status: 404 });
  return authorize(request, env, requestId, path, "moderator", submit);
}

async function authorize(
  request: Request,
  env: Env,
  requestId: string,
  path: string,
  role: "moderator" | "member",
  target: ProtectedRead | ModeratorWrite,
): Promise<Response> {
  const { method } = request;
  const unavailable = () => endpointFailure(request, requestId, new Headers(), true);
  let session;
  try {
    session = await readProtectedSession(request, env, method === "GET" ? role : false);
  } catch (error) {
    console.error("Could not verify protected session", {
      exception: exceptionClass(error),
      request_id: requestId,
    });
    const response = await unavailable();
    if (role === "member") response.headers.set("cache-control", "private, no-store");
    return response;
  }
  if (!session) return loginBounceResponse(request, path, env, requestId);
  // A lost rotation returns the winner's row, which can have different roles.
  const { row, renewal, store } = session;
  if (!row[role]) {
    if (isFeedErrorPath(path))
      return new Response("Forbidden", {
        status: 403,
        headers: {
          "cache-control": "no-store, private",
          "content-type": "text/plain; charset=UTF-8",
          vary: "Accept",
        },
      });
    return forbiddenPageResponse(request, requestId);
  }

  const read = method === "GET" || method === "HEAD";
  let response: Response;
  if (typeof target === "function") {
    response = await target({ id: row.userId, username: row.username });
  } else if (read && path !== "/leaderboards/members") {
    response = await memberReadResponse(
      { method, requestId, route: target.access.route },
      () => ({ ...target.access, viewer: row.userId }),
      async (entry) => {
        const sink = await kitAccessSink(env)();
        if (!sink) throw new Error("Missing audit database");
        return sink(entry);
      },
      target.render,
      undefined,
      unavailable,
    );
  } else {
    response = await target.render();
  }
  if (role === "member" || !response.headers.get("cache-control")?.includes("no-store"))
    response.headers.set("cache-control", "private, no-store");
  if (renewal) {
    try {
      const next = await hashToken(renewal.replacement);
      // A logout while rendering or auditing must not reissue the replacement.
      if ((await store.get(next)) && (await store.statusHash(next))) {
        const cookie = (name: string, value: string) =>
          signedCookieHeader(name, value, env.SESSION_SECRET, SESSION_TTL_SECONDS);
        response.headers.append("set-cookie", await cookie(SESSION_COOKIE, renewal.replacement));
        if (role === "member" && renewal.statusKey)
          response.headers.append(
            "set-cookie",
            await cookie(AUTH_STATUS_COOKIE, renewal.statusKey),
          );
      }
    } catch (error) {
      console.error("Could not revalidate protected session", {
        exception: exceptionClass(error),
        request_id: requestId,
      });
      return unavailable();
    }
  }
  return response;
}
