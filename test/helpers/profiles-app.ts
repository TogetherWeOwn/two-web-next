import { vi } from "vitest";
import type { Env } from "../../src/env";
import { writeKitProfileEndpoint } from "../../src/profiles/kit-write";
import {
  KIT_PROFILE_WRITE_ROUTE_ID,
  KIT_PROFILE_WRITE_ROUTES,
  profileWritePath,
} from "../../src/profiles/kit-write-route";
import type { ProfileDeps } from "../../src/profiles/routes-shared";
import { dispatchHookRequest } from "../../src/route-ownership";
import { memberStatsWithBudget } from "../../src/profiles/stats";
import siteApp from "./site-app";

type Bindings = Env & { profileDeps?: ProfileDeps };

vi.mock(import("../../src/profiles/kit"), async (importOriginal) => {
  const kit = await importOriginal();
  return {
    ...kit,
    kitProfileDeps(env: Bindings) {
      const { store, stats } = env.profileDeps ?? {};
      return {
        ...kit.kitProfileDeps(env),
        ...(store && { storeFor: async () => store }),
        ...(stats && { statsFor: (id: string) => memberStatsWithBudget(stats, id) }),
      };
    },
  };
});

vi.mock(import("../../src/kit-access-sink"), async (importOriginal) => {
  const { kitAccessSink } = await importOriginal();
  return {
    kitAccessSink(env: Bindings) {
      const sink = env.profileDeps?.accessLog;
      return sink ? async () => sink : kitAccessSink(env);
    },
  };
});

/** SvelteKit owns page loads, misses and unsupported verbs. Exercise the
 * production save endpoint with injected stores for isolated writes. Pass
 * true to include the hook for origin enforcement and request correlation. */
export function profilePages(deps: ProfileDeps = {}, logged: boolean | string = false) {
  return {
    request(input: string | Request | URL, init?: RequestInit, env: object = {}) {
      const bindings = {
        ...env,
        ...(deps.sessionStore && { SESSION_STORE: deps.sessionStore }),
        profileDeps: deps,
      } as Bindings;
      const request =
        input instanceof Request && !init
          ? input
          : new Request(
              typeof input === "string"
                ? new URL(input, bindings.APP_URL ?? "http://localhost")
                : input,
              init,
            );
      const url = new URL(request.url);
      if (!["PATCH", "POST"].includes(request.method) || !profileWritePath.test(url.pathname))
        return siteApp.fetch(request, bindings);
      const save = (requestId?: string) =>
        writeKitProfileEndpoint(request, bindings, requestId, "route", deps);
      if (logged !== true) return save(logged || undefined);
      return dispatchHookRequest(
        { request, url, route: { id: KIT_PROFILE_WRITE_ROUTE_ID } },
        {
          appUrl: bindings.APP_URL,
          publicEnv: bindings,
          resolve: ({ locals }) => save((locals as { requestId: string }).requestId),
          apiFamilies: [{ flag: "true", routes: KIT_PROFILE_WRITE_ROUTES }],
        },
      );
    },
  };
}

export { profilePages as profilesApp };
