import { vi } from "vitest";
import type { steamStore } from "../../src/steam/store";
import { origin, steamId } from "./steam-assertion";

export const memberId = "900000000000000001";
export const env = {
  APP_URL: origin,
  STEAM_LINKING_ENABLED: "true",
  STEAM_WEB_API_KEY: "fixture-key",
  SESSION_SECRET: "fixture-only-session-signing-value",
};
const opener = "/auth/steam/login";

export function setup() {
  const isActive = vi.fn(async () => true);
  const store = {
    start: vi.fn(async () => true),
    claim: vi.fn(async () => true),
    complete: vi.fn(async () => true),
    unlink: vi.fn(async () => {}),
    setConsent: vi.fn(async () => true),
    setCommunitySnapshotsOptOut: vi.fn(async () => {}),
    claimSync: vi.fn<ReturnType<typeof steamStore>["claimSync"]>(async () => ({
      kind: "claimed",
      steamId,
    })),
    backOff: vi.fn(async () => {}),
    finishSync: vi.fn(async () => true),
  };
  const principal = vi.fn(async () => ({ memberId, lineage: "test-lineage", isActive }));
  const fetcher = vi.fn<typeof fetch>();
  const throttle = vi.fn(async (): Promise<Response | null> => null);
  return {
    store,
    isActive,
    fetcher,
    principal,
    throttle,
    deps: { store: async () => store, principal, fetcher, limitRequest: throttle },
  };
}

export function startRequest(headers: HeadersInit = { "sec-fetch-site": "same-origin" }) {
  return new Request(origin + opener, { headers });
}

export function post(action: string, fields?: URLSearchParams, from = origin) {
  return new Request(`${origin}/auth/steam/${action}`, {
    method: "POST",
    headers: { origin: from },
    body: fields,
  });
}
