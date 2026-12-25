import { serializeSigned } from "./signed-cookie.mjs";
import type { Env, Session } from "../../src/env";
import {
  fetchKitEventWrite,
  matchEventWrite,
  refuseKitEventWriteOrigin,
} from "../../src/events/kit-event-write-fetch";
import { KIT_EVENT_WRITE_ROUTES } from "../../src/events/kit-event-write-routes";
import type { SessionReader } from "../../src/events/routes-shared";
import { dispatchHookRequest } from "../../src/route-ownership";
import { SESSION_COOKIE } from "../../src/session-cookie";
import { createMemorySessionStore, hashToken, newSessionToken } from "../../src/sessions";
import { siteApp } from "./site-app";

function testRequest(input: Request | string | URL, init: RequestInit | undefined, env: Env) {
  if (input instanceof Request && !init) return input;
  return new Request(typeof input === "string" ? new URL(input, env.APP_URL) : input, init);
}

/** Seed the same signed session the Kit load function reads. */
export function eventPages(
  read: () => Promise<Session | null> = async () => null,
  onSessionRead?: () => void,
) {
  return {
    async request(input: Request | string | URL, init: RequestInit | undefined, bindings: Env) {
      const raw = testRequest(input, init, bindings);
      if ("SESSION_STORE" in bindings) return siteApp.fetch(raw, bindings);
      const session = await read();
      const store = createMemorySessionStore();
      if (onSessionRead) {
        const get = store.get.bind(store);
        store.get = (hash) => {
          onSessionRead();
          return get(hash);
        };
      }
      const env = {
        ...bindings,
        SESSION_STORE: store,
        SESSION_SECRET: bindings.SESSION_SECRET ?? "test-session-secret-at-least-32-bytes-long",
      };
      if (!session) return siteApp.fetch(raw, env);
      const token = newSessionToken();
      await store.create({
        ...session,
        userId: session.id,
        tokenHash: await hashToken(token),
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const cookie = await serializeSigned(SESSION_COOKIE, token, env.SESSION_SECRET, {
        secure: true,
        path: "/",
      });
      const request = new Request(raw);
      request.headers.append("cookie", cookie.split(";")[0]!);
      return siteApp.fetch(request, env);
    },
  };
}

/** Run admission and the real mutation handler, with the supplied session reader.
 * Correlation tests also run the Kit hook that assigns and logs the request ID. */
export function eventWrites(read: SessionReader, logged = false) {
  return {
    async request(input: Request | string | URL, init: RequestInit | undefined, env: Env) {
      const request = testRequest(input, init, env);
      if (!logged) return fetchKitEventWrite(request, env, undefined, read);
      const route = matchEventWrite(request)?.route;
      if (!route) throw new Error("Missing event write route");
      const id = "dynamic" in route ? route.dynamic.id : route.path;
      if (!request.headers.has("origin")) request.headers.set("origin", env.APP_URL);
      return dispatchHookRequest(
        { request, url: new URL(request.url), route: { id } },
        {
          appUrl: env.APP_URL,
          publicEnv: env,
          resolve: ({ locals }) =>
            fetchKitEventWrite(request, env, (locals as { requestId: string }).requestId, read),
          apiFamilies: [
            {
              flag: "true",
              routes: KIT_EVENT_WRITE_ROUTES,
              crossOriginRefusal: (raw, requestId) =>
                refuseKitEventWriteOrigin(raw, env, requestId),
            },
          ],
        },
      );
    },
  };
}
