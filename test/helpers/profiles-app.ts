import { vi } from "vitest";
import type { Env } from "../../src/env";
import { profilesApp, type ProfileDeps } from "../../src/profiles/routes";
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

export function profilePages(deps: ProfileDeps = {}) {
  const writes = profilesApp(deps);
  return {
    writes,
    request(input: string | Request | URL, init?: RequestInit, env: object = {}) {
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method !== "GET" && method !== "HEAD") return writes.request(input, init, env);
      return siteApp.request(input, init, {
        ...env,
        ...(deps.sessionStore && { SESSION_STORE: deps.sessionStore }),
        profileDeps: deps,
      });
    },
  };
}
