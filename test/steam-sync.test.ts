import { describe, expect, it, vi } from "vitest";
import { respondToSteamSync, STEAM_SYNC_PATH } from "../src/steam/manual-sync";
import { syncSteamDaily, syncSteamMember } from "../src/steam/sync";
import { env } from "./helpers/member-data";
import { origin, steamId } from "./helpers/steam-assertion";

function syncStore() {
  return {
    claimSync: vi.fn<Parameters<typeof syncSteamMember>[0]["claimSync"]>(async () => ({
      kind: "claimed",
      steamId,
    })),
    finishSync: vi.fn(async () => true),
    backOff: vi.fn(async () => {}),
    dueForSync: vi.fn(async () => Array.from({ length: 10 }, (_, i) => ({ memberId: `${i}` }))),
  };
}

describe("Steam sync", () => {
  it("gates the member POST before credentials, then requires exact origin and a session", async () => {
    const request = (site: string) =>
      new Request(origin + STEAM_SYNC_PATH, {
        method: "POST",
        headers: { origin: site },
      });
    const enabled = {
      ...env,
      APP_URL: origin,
      STEAM_LINKING_ENABLED: "true",
      STEAM_WEB_API_KEY: "fixture-key",
    };
    expect(
      (await respondToSteamSync(request(origin), { ...enabled, STEAM_LINKING_ENABLED: "false" }))
        .status,
    ).toBe(404);
    expect(
      (await respondToSteamSync(request("https://elsewhere.example.test"), enabled)).status,
    ).toBe(403);
    expect((await respondToSteamSync(request(origin), enabled)).status).toBe(401);
  });

  it("rechecks the manual session and clears prior games when Steam says the library is private", async () => {
    const store = syncStore();
    const fetcher = vi.fn(async () => Response.json({ response: {} }));
    await expect(
      syncSteamMember(store, "member", "fixture-key", {
        fetcher,
        beforeCommit: async () => false,
      }),
    ).resolves.toBe("session-ended");
    expect(store.finishSync).not.toHaveBeenCalled();
    await expect(syncSteamMember(store, "member", "fixture-key", { fetcher })).resolves.toBe(
      "private",
    );
    expect(store.claimSync).toHaveBeenLastCalledWith("member", expect.any(String), false);
    expect(store.finishSync).toHaveBeenCalledExactlyOnceWith(
      "member",
      store.claimSync.mock.lastCall?.[1],
      [],
    );
  });

  it("backs off on Steam throttling and leaves the rest of the page for a later pass", async () => {
    const store = syncStore();
    const fetcher = vi.fn(
      async () =>
        new Response(null, {
          status: 429,
          headers: { "retry-after": "900" },
        }),
    );
    await syncSteamDaily(store, "fixture-key", fetcher);
    expect(store.dueForSync).toHaveBeenCalledExactlyOnceWith(100);
    expect(store.claimSync).toHaveBeenCalledTimes(5);
    expect(store.claimSync).toHaveBeenLastCalledWith("4", expect.any(String), true);
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(store.backOff).toHaveBeenCalledWith(900);
    expect(store.finishSync).not.toHaveBeenCalled();
  });
});
