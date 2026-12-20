import { eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import { games } from "../src/db/catalog-schema";
import { memberAlertDeliveries, users } from "../src/db/schema";
import { accountGameLists } from "../src/games/account-lists";
import { alertDeliveryStore, deliveryNonce } from "../src/games/alert-delivery";
import { alertEmailStore } from "../src/games/alert-email";
import { alertEmailUrl, sendAlertEmail } from "../src/games/alert-email-mail";
import { deliverPriceAlerts, discordDm } from "../src/games/alert-send";
import { alertStopKey, alertStopUrl, stopPriceAlerts } from "../src/games/alert-stop";
import type { GdaClient, GdaPrice } from "../src/games/gda";
import { pgPruneStores } from "../src/jobs/postgres";
import { type MemberDataFixture, testDatabaseUrl } from "./helpers/member-data-db";
import { useEventReadFixture } from "./helpers/event-read-fixture";

const SECRET = "s".repeat(32);
const APP_URL = "https://togetherweown.test";
const GUILD_ID = "7";
const NOW = Date.parse("2026-12-20T12:00:00Z");
const M1 = "100000000000009001";
const M2 = "100000000000009002";

const priced = (cents: number): GdaPrice => ({
  region: "us",
  status: "priced",
  checkedAt: new Date(NOW - 60_000).toISOString(),
  price: { currency: "USD", exponent: 2, initialMinor: 5999, finalMinor: cents },
});

const gdaFor = (byApp: Record<string, number>): GdaClient => ({
  gameByIgdbId: vi.fn(),
  gameGlobalRank: vi.fn(),
  steamPrices: vi.fn(async (appId: string) => {
    const cents = byApp[appId];
    if (cents === undefined) return { ok: false as const, reason: "not_found" as const };
    return {
      ok: true as const,
      data: { store: "steam" as const, productId: appId, prices: [priced(cents)] },
    };
  }),
  steamPricesBatch: vi.fn(),
  steamUsHistory: vi.fn(),
  subscriptionGameIds: vi.fn(),
  gamePrices: vi.fn(),
});

describe("deliveryNonce", () => {
  it("encodes UUID delivery keys into 22-character base64url Discord nonces", () => {
    const key = crypto.randomUUID();
    const nonce = deliveryNonce(key);
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(nonce.length).toBeLessThanOrEqual(25);
    expect(deliveryNonce(key)).toBe(nonce);
    expect(deliveryNonce(crypto.randomUUID())).not.toBe(nonce);
    expect(() => deliveryNonce("not-a-uuid")).toThrow("Invalid delivery key");
  });
});

describe("price alert retry deduplication (real Postgres)", () => {
  let fixture: MemberDataFixture;

  useEventReadFixture(async (created) => {
    fixture = created;
  }, "Price alert retry deduplication tests");

  afterEach(() => vi.restoreAllMocks());

  async function seed() {
    await fixture.reset();
    await fixture.db.delete(games);
    await fixture.db.insert(games).values([
      {
        igdbId: 1,
        slug: "kestrel-run",
        name: "Kestrel Run",
        steamAppId: 9900101,
        allowlisted: true,
        fetchedAt: new Date("2026-12-01T00:00:00Z"),
        staleAt: new Date("2026-12-21T00:00:00Z"),
      },
      {
        igdbId: 2,
        slug: "quiet-harbor",
        name: "Quiet Harbor",
        steamAppId: 9900102,
        allowlisted: true,
        fetchedAt: new Date("2026-12-01T00:00:00Z"),
        staleAt: new Date("2026-12-21T00:00:00Z"),
      },
    ]);
    const emailStore = alertEmailStore(fixture.db);
    for (const id of [M1, M2]) {
      await fixture.db
        .insert(users)
        .values({ id, username: `synth_${id.slice(-4)}`, member: true });
      const pending = await emailStore.request(id, `m${id.slice(-4)}@synthetic.test`);
      if (pending) await emailStore.confirm(pending.id);
    }
    const lists = accountGameLists(fixture.db);
    await lists.set(M1, 1, "wishlist");
    await lists.set(M2, 1, "wishlist");
    return lists;
  }

  it.each(["discord", "email"] as const)(
    "prevents duplicates on %s crash after provider acceptance without sender deduplication",
    async (channel) => {
      vi.spyOn(console, "info").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const lists = await seed();
      await lists.setAlert(M1, "kestrel-run", {
        belowCents: 2000,
        discord: channel === "discord",
        email: channel === "email",
      });

      const receipts: { key: string | null; body: string }[] = [];
      let failFirst = true;
      const stopKey = (await alertStopKey(SECRET))!;

      const runPass = async (storeOpts = { leaseMs: 60 }) => {
        const store = alertDeliveryStore(fixture.db, channel, storeOpts);
        if (channel === "discord") {
          const transport: typeof fetch = async (input, init) => {
            const url = String(input);
            if (url.endsWith("/users/@me/channels")) return Response.json({ id: "555" });
            if (url.includes("/guilds/")) return Response.json({});
            const payload = JSON.parse(String(init?.body)) as {
              content: string;
              nonce?: string;
              enforce_nonce?: boolean;
            };
            expect(payload.enforce_nonce).toBe(true);
            expect(payload.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
            receipts.push({ key: payload.nonce ?? null, body: payload.content });
            if (failFirst) {
              failFirst = false;
              throw new Error("worker killed after acceptance");
            }
            return Response.json({ id: "1" });
          };
          const dm = discordDm("bot", GUILD_ID, transport);
          const wrappedStore = {
            ...store,
            settle: async (key: string, outcome: "consumed" | "release") => {
              if (!failFirst && receipts.length === 1 && outcome === "consumed") {
                throw new Error("worker stopped before settle commit");
              }
              return store.settle(key, outcome);
            },
          };
          return deliverPriceAlerts({
            store: wrappedStore,
            gda: gdaFor({ "9900101": 1500 }),
            dm,
            stopUrl: (id) => alertStopUrl(stopKey, APP_URL, id),
            now: NOW,
            clock: () => NOW,
          });
        }
        const mailer = {
          fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
            const headers = new Headers(init?.headers);
            const key = headers.get("idempotency-key");
            expect(key).toMatch(/^[0-9a-f-]{36}$/);
            receipts.push({ key, body: String(init?.body) });
            if (failFirst) {
              failFirst = false;
              return new Response(null, { status: 202 });
            }
            return new Response(null, { status: 202 });
          },
        } as unknown as Fetcher;
        const wrappedStore = {
          ...store,
          settle: async (key: string, outcome: "consumed" | "release") => {
            if (!failFirst && receipts.length === 1 && outcome === "consumed") {
              throw new Error("worker stopped before settle commit");
            }
            return store.settle(key, outcome);
          },
        };
        return deliverPriceAlerts({
          store: wrappedStore,
          gda: gdaFor({ "9900101": 1500 }),
          email: async ({ address, id }, body, key) =>
            sendAlertEmail(mailer, address, body, await alertEmailUrl(APP_URL, SECRET, id), key),
          now: NOW,
          clock: () => NOW,
        });
      };

      const first = await runPass();
      expect(first.failed).toBe(1);
      expect(receipts).toHaveLength(1);
      expect(await fixture.db.$count(memberAlertDeliveries)).toBe(1);

      const store2 = alertDeliveryStore(fixture.db, channel, { leaseMs: 60 });
      const send2 = vi.fn(async () => "sent" as const);
      await deliverPriceAlerts({
        store: store2,
        gda: gdaFor({ "9900101": 1500 }),
        ...(channel === "discord"
          ? { dm: async () => send2, stopUrl: (id: string) => alertStopUrl(stopKey, APP_URL, id) }
          : { email: send2 }),
        now: NOW,
        clock: () => NOW,
      });
      expect(send2).not.toHaveBeenCalled();
      expect(receipts).toHaveLength(1);

      await new Promise((r) => setTimeout(r, 80));
      await deliverPriceAlerts({
        store: store2,
        gda: gdaFor({ "9900101": 1500 }),
        ...(channel === "discord"
          ? { dm: async () => send2, stopUrl: (id: string) => alertStopUrl(stopKey, APP_URL, id) }
          : { email: send2 }),
        now: NOW,
        clock: () => NOW,
      });
      expect(send2).not.toHaveBeenCalled();
      expect(receipts).toHaveLength(1);
      expect(await fixture.db.$count(memberAlertDeliveries)).toBe(0);
      expect((await lists.read(M1)).alerts).toEqual({});

      await lists.setAlert(M1, "kestrel-run", {
        belowCents: 1400,
        discord: channel === "discord",
        email: channel === "email",
      });
      const sendLater = vi.fn(async () => "sent" as const);
      const later = await deliverPriceAlerts({
        store: alertDeliveryStore(fixture.db, channel),
        gda: gdaFor({ "9900101": 1200 }),
        ...(channel === "discord"
          ? {
              dm: async () => async (c) => {
                await c();
                return sendLater();
              },
              stopUrl: (id: string) => alertStopUrl(stopKey, APP_URL, id),
            }
          : { email: sendLater }),
        now: NOW,
        clock: () => NOW,
      });
      expect(later.fired).toBe(1);
      expect(sendLater).toHaveBeenCalledOnce();
      expect(await fixture.db.$count(memberAlertDeliveries)).toBe(0);
    },
  );

  it("recovers post-claim pre-send crash only inside provider dedupWindowMs and fails closed once expired", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const lists = await seed();
    await lists.setAlert(M1, "kestrel-run", { belowCents: 2000, discord: true, email: false });

    const dedupStore = alertDeliveryStore(fixture.db, "discord", {
      leaseMs: 40,
      dedupWindowMs: 120_000,
    });
    const firstClaim = await dedupStore.claim(M1, [
      { igdbId: 1, steamAppId: "9900101", cents: 1500 },
    ]);
    expect(firstClaim).not.toBeNull();
    await new Promise((r) => setTimeout(r, 60));

    const reclaimed = await dedupStore.claim(M1, [
      { igdbId: 1, steamAppId: "9900101", cents: 1500 },
    ]);
    expect(reclaimed).toMatchObject({
      deliveryKey: firstClaim!.deliveryKey,
      reclaimed: true,
    });
    expect(reclaimed!.fired.map((f) => f.igdbId)).toEqual([1]);

    await fixture.db.execute(
      sql`UPDATE ${memberAlertDeliveries} SET claimed_at = claimed_at - interval '10 minutes', lease_until = lease_until - interval '10 minutes'`,
    );
    expect(await dedupStore.reconcile()).toBe(1);
    expect(await fixture.db.$count(memberAlertDeliveries)).toBe(0);
    expect((await lists.read(M1)).alerts).toEqual({});
  });

  it("releases claim on definitive 429 without resurrecting a concurrent /alerts/stop", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const lists = await seed();
    await lists.setAlert(M1, "kestrel-run", { belowCents: 2000, discord: false, email: true });
    await lists.setAlert(M2, "kestrel-run", { belowCents: 2000, discord: false, email: true });

    const store = alertDeliveryStore(fixture.db, "email");
    const c1 = await store.claim(M1, [{ igdbId: 1, steamAppId: "9900101", cents: 1500 }]);
    const c2 = await store.claim(M2, [{ igdbId: 1, steamAppId: "9900101", cents: 1500 }]);
    expect(c1 && c2).toBeTruthy();

    expect(await stopPriceAlerts(fixture.db, M2)).toBe(1);

    await store.settle(c1!.deliveryKey, "release");
    await store.settle(c2!.deliveryKey, "release");

    expect(await fixture.db.$count(memberAlertDeliveries)).toBe(0);
    expect((await lists.read(M1)).alerts["kestrel-run"]).toBeDefined();
    expect((await lists.read(M2)).alerts).toEqual({});
  });

  it("prunes stale abandoned delivery claims older than 24h during account retention pass", async () => {
    const lists = await seed();
    await lists.setAlert(M1, "kestrel-run", { belowCents: 2000, discord: true, email: false });
    const store = alertDeliveryStore(fixture.db, "discord");
    await store.claim(M1, [{ igdbId: 1, steamAppId: "9900101", cents: 1500 }]);
    await fixture.db.execute(
      sql`UPDATE ${memberAlertDeliveries} SET lease_until = clock_timestamp() - interval '25 hours'`,
    );
    const url = testDatabaseUrl(process.env.DATABASE_URL!);
    const pruneClient = postgres(url.href, {
      max: 1,
      port: 5432,
      password: () => url.password,
      onnotice: () => {},
      connection: { search_path: fixture.schemaName },
    });
    try {
      const prune = pgPruneStores(pruneClient, { accountRetention: true });
      await prune.memberGameLists!.pruneOlderThan(new Date(NOW));
    } finally {
      await pruneClient.end({ timeout: 1 });
    }
    expect(
      await fixture.db.$count(memberAlertDeliveries, eq(memberAlertDeliveries.memberId, M1)),
    ).toBe(0);
    expect((await lists.read(M1)).alerts).toEqual({});
  });

  it("clears a consumed claim even if guild membership flips off mid-send", async () => {
    const lists = await seed();
    await lists.setAlert(M1, "kestrel-run", { belowCents: 2000, discord: true, email: false });
    const store = alertDeliveryStore(fixture.db, "discord");
    const claimed = await store.claim(M1, [{ igdbId: 1, steamAppId: "9900101", cents: 1500 }]);
    expect(claimed).not.toBeNull();

    await fixture.db.update(users).set({ member: false }).where(eq(users.id, M1));
    expect(await store.settle(claimed!.deliveryKey, "consumed")).toBe(1);
    await fixture.db.update(users).set({ member: true }).where(eq(users.id, M1));

    expect(await fixture.db.$count(memberAlertDeliveries)).toBe(0);
    expect((await lists.read(M1)).alerts).toEqual({});
  });
});
