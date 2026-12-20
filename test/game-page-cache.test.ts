import type postgres from "postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installPerRequestStatementBound } from "../src/db/connection";
import { listGameUpcoming } from "../src/events/reads";
import { loadCatalogGame } from "../src/games/catalog";
import {
  bufferGamePageView,
  catalogCacheKey,
  catalogCacheTtlSeconds,
  GAME_PAGE_CACHE_MAX_TTL_SECONDS,
  GAME_PAGE_STALE_CACHE_TTL_SECONDS,
  GAME_PAGE_VIEW_BATCH_SIZE,
  gdaCacheKey,
  gdaCacheTtlSeconds,
  resetGamePageViewBufferForTests,
  serializePublicReviews,
  takePendingViews,
} from "../src/games/game-page-cache";
import { gdaGamePageWithMeta } from "../src/games/gda-read";
import type { GdaClient } from "../src/games/gda";
import { steamPopularity } from "../src/games/worldwide-popularity";
import { createPostgresSessionStore, sessionReadFacts, type Sql } from "../src/sessions";

afterEach(() => {
  resetGamePageViewBufferForTests();
  vi.restoreAllMocks();
});

describe("game page read batching and query elimination", () => {
  it("keeps steamPopularity free of inline SQL comments so catalog and upcoming-events reads batch in one bound transaction", async () => {
    const sqlText = new PgDialect().sqlToQuery(steamPopularity).sql;
    expect(sqlText).not.toMatch(/--|\/\*/);

    const txSqls: string[] = [];
    let releaseGate!: () => void;
    const reserveGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const fakeConnection = {
      unsafe(text: string) {
        txSqls.push(text.replace(/\s+/g, " ").trim());
        const query = {
          text,
          values: () => query,
          then: (resolve: (v: unknown[]) => void) => resolve([]),
        };
        return query;
      },
      async batch(parts: { text: string }[]) {
        return parts.map(() => []);
      },
      release: () => undefined,
    };
    const fakeClient = {
      unsafe: () => ({ execute: async () => [] }),
      begin: async () => [],
      reserve: async () => {
        await reserveGate;
        return fakeConnection;
      },
    };
    const bound = installPerRequestStatementBound(fakeClient as unknown as postgres.Sql, {
      groupReads: true,
    });
    const db = drizzle(async (query, params) => ({
      rows: (await bound.unsafe(query, params as never[]).values()) as unknown[],
    }));

    const pending = Promise.all([
      listGameUpcoming(db as never, "drift-vale"),
      loadCatalogGame(db as never, "drift-vale", () => undefined, {
        includeOffers: true,
        countView: false,
        enqueueHydration: false,
        includeSteamStore: true,
        rankScope: "global",
      }),
    ]);
    await Promise.resolve();
    await Promise.resolve();
    releaseGate();
    await pending;

    const begins = txSqls.filter((stmt) => stmt.toLowerCase() === "begin");
    const commits = txSqls.filter((stmt) => stmt.toLowerCase() === "commit");
    expect(begins).toHaveLength(1);
    expect(commits).toHaveLength(1);
  });

  it("exposes statusHash via sessionReadFacts from store.get so live Postgres review auth needs no second web_sessions query", async () => {
    const calls: string[] = [];
    const sql = (async (strings: TemplateStringsArray) => {
      const text = strings.join(" ").replace(/\s+/g, " ").trim();
      calls.push(text);
      return [
        {
          user_id: "900000000000001002",
          username: "synth-member",
          avatar: null,
          member: true,
          moderator: false,
          status_hash: "lineage-abc",
          role_recheck_due: false,
        },
      ];
    }) as unknown as Sql;
    const store = createPostgresSessionStore(sql);
    const row = await store.get("token-hash-1");
    expect(row).not.toBeNull();
    expect(sessionReadFacts(row!, "token-hash-1")).toEqual({
      statusHash: "lineage-abc",
      roleRecheckDue: false,
    });
    expect(calls).toHaveLength(1);
  });
});

describe("game page public cache isolation and TTL clamping", () => {
  it("isolates namesake slugs, origins, rank scopes, and offer selections into distinct cache keys", async () => {
    const baseCatalog = {
      version: "v1",
      dbScope: "db-1",
      origin: "https://togetherweown.com",
      slug: "drift-vale",
      dealsEnabled: true,
      includeSteamStore: true,
      rankScope: "global" as const,
      reviewsEnabled: true,
    };
    const [kMain, kNamesake, kCommunity, kOtherOrigin, kHead] = await Promise.all([
      catalogCacheKey(baseCatalog),
      catalogCacheKey({ ...baseCatalog, slug: "drift-vale-2" }),
      catalogCacheKey({ ...baseCatalog, rankScope: "community" }),
      catalogCacheKey({ ...baseCatalog, origin: "https://other.example" }),
      catalogCacheKey({ ...baseCatalog, includeSteamStore: false }),
    ]);
    expect(new Set([kMain, kNamesake, kCommunity, kOtherOrigin, kHead]).size).toBe(5);

    const baseGda = {
      version: "v1",
      gdaApiUrl: "https://gda.example.test",
      igdbId: 1,
      slug: "drift-vale",
      priceAppId: 9900010,
      includeGlobalRank: true,
      asked: null as { store: string; productId: string; region: string } | null,
      localName: "Drift Vale",
      localGenres: ["Adventure"],
      localPlatforms: ["PC"],
      localReleaseDate: "2026-06-15",
      deals: [],
    };
    const [gNone, gStdUs, gDeluxeUs, gStdDe, gNamesake] = await Promise.all([
      gdaCacheKey(baseGda),
      gdaCacheKey({ ...baseGda, asked: { store: "steam", productId: "9900010", region: "us" } }),
      gdaCacheKey({ ...baseGda, asked: { store: "steam", productId: "9900011", region: "us" } }),
      gdaCacheKey({ ...baseGda, asked: { store: "steam", productId: "9900010", region: "de" } }),
      gdaCacheKey({ ...baseGda, igdbId: 2, slug: "drift-vale-2", priceAppId: 9900020 }),
    ]);
    expect(new Set([gNone, gStdUs, gDeluxeUs, gStdDe, gNamesake]).size).toBe(5);
  });

  it("clamps catalog TTL against deal expiry, upcoming event end, and stale_at, refusing expired entries", () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    expect(
      catalogCacheTtlSeconds(
        { stale: false, staleAt: "2099-01-01T00:00:00Z", steamFallback: false },
        [{ validUntil: "2099-01-01T00:00:00Z" }],
        [{ endsAt: "2099-01-01T00:00:00Z" }],
        now,
      ),
    ).toBe(GAME_PAGE_CACHE_MAX_TTL_SECONDS);

    expect(
      catalogCacheTtlSeconds(
        { stale: false, staleAt: "2099-01-01T00:00:00Z", steamFallback: false },
        [{ validUntil: "2026-12-20T12:00:12.000Z" }],
        [],
        now,
      ),
    ).toBe(11);

    expect(
      catalogCacheTtlSeconds(
        { stale: false, staleAt: "2099-01-01T00:00:00Z", steamFallback: false },
        [{ validUntil: "2026-12-20T12:00:00.500Z" }],
        [],
        now,
      ),
    ).toBe(0);

    expect(
      catalogCacheTtlSeconds(
        { stale: true, staleAt: "2026-12-19T00:00:00Z", steamFallback: false },
        [],
        [],
        now,
      ),
    ).toBe(GAME_PAGE_STALE_CACHE_TTL_SECONDS);
  });

  it("refuses to cache transient GDA errors while allowing stable missing-price responses with clamped TTL", async () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    expect(gdaCacheTtlSeconds({ cacheable: false, minExpiryMs: now + 60_000 }, now)).toBe(0);
    expect(gdaCacheTtlSeconds({ cacheable: true, minExpiryMs: now + 20_000 }, now)).toBe(19);

    const failingClient: GdaClient = {
      gameByIgdbId: async () => ({ ok: false, reason: "timeout" }),
      gameGlobalRank: async () => ({ ok: false, reason: "timeout" }),
      steamPrices: async () => ({ ok: false, reason: "timeout" }),
      gamePrices: async () => ({ ok: false, reason: "timeout" }),
      steamUsHistory: async () => ({ ok: false, reason: "timeout" }),
      steamPricesBatch: async () => ({ ok: false, reason: "timeout" }),
      subscriptionGameIds: async () => ({ ok: false, reason: "timeout" }),
    };
    const local = {
      name: "Drift Vale",
      genres: ["Adventure"],
      platforms: ["PC"],
      releaseDate: "2026-06-15",
      deals: [],
    };
    const degraded = await gdaGamePageWithMeta(failingClient, local, 1, "drift-vale", 9900010);
    expect(degraded.meta.cacheable).toBe(false);
    expect(gdaCacheTtlSeconds(degraded.meta, now)).toBe(0);
  });

  it("strips private member fields when serializing public reviews and coalesces warm view writes", () => {
    const pub = serializePublicReviews({
      score: { average: 4.5, count: 3 },
      reviews: [
        { id: "r1", rating: 5, body: "Great", createdAt: new Date("2026-12-01T00:00:00Z") },
      ],
      writer: true,
      own: { id: "r2", rating: 2, body: "SECRET_PENDING", status: "pending" },
    } as never);
    expect(pub).toEqual({
      score: { average: 4.5, count: 3 },
      reviews: [{ id: "r1", rating: 5, body: "Great", createdAt: "2026-12-01T00:00:00.000Z" }],
    });
    expect(JSON.stringify(pub)).not.toContain("SECRET_PENDING");

    for (let i = 1; i < GAME_PAGE_VIEW_BATCH_SIZE; i++) {
      expect(bufferGamePageView("db-1", 42)).toBe(0);
    }
    expect(bufferGamePageView("db-1", 42)).toBe(GAME_PAGE_VIEW_BATCH_SIZE);
    expect(bufferGamePageView("db-1", 42)).toBe(0);
    expect(bufferGamePageView("db-1", 42)).toBe(0);
    expect(takePendingViews("db-1", 42)).toBe(2);
    expect(takePendingViews("db-1", 42)).toBe(0);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { signedCookieHeader } from "../src/http/signed-cookie";
import { hashToken, newSessionToken } from "../src/sessions";

describe("gameReviewsFor session-read elimination and cached public reviews", () => {
  const ENV_KEY = "__gamePageCacheReviewsEnv";
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

  it("reuses Postgres sessionReadFacts without calling store.statusHash and queries only ownReview on cached public hits", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "game-reviews-cache-"));
    const outfile = join(scratch, "reviews.mjs");
    (globalThis as Record<string, unknown>)[ENV_KEY] = { env: {} };
    try {
      await build({
        stdin: {
          contents: `export { gameReviewsFor } from ${JSON.stringify(join(repoRoot, "web/src/lib/server/game-reviews.ts"))}; export { createPostgresSessionStore } from ${JSON.stringify(join(repoRoot, "src/sessions.ts"))};`,
          resolveDir: repoRoot,
          loader: "ts",
        },
        bundle: true,
        platform: "node",
        format: "esm",
        outfile,
        logLevel: "warning",
        absWorkingDir: repoRoot,
        nodePaths: [join(repoRoot, "node_modules")],
        banner: {
          js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
        },
        plugins: [
          {
            name: "reviews-stubs",
            setup(plugin) {
              plugin.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
                path: "workers",
                namespace: "reviews-stubs",
              }));
              plugin.onLoad({ filter: /^workers$/, namespace: "reviews-stubs" }, () => ({
                contents: `export const env = globalThis[${JSON.stringify(ENV_KEY)}].env;`,
                loader: "js",
              }));
            },
          },
        ],
      });
      const mod = (await import(pathToFileURL(outfile).href)) as {
        gameReviewsFor: (request: Request, slug: string, options?: unknown) => Promise<unknown>;
        createPostgresSessionStore: typeof createPostgresSessionStore;
      };
      const secret = "synthetic-session-secret-0123456789abcdef";
      const token = newSessionToken();
      const expectedHash = await hashToken(token);
      const cookie = (await signedCookieHeader("__Host-two_session", token, secret, 3600)).split(
        ";",
      )[0]!;

      const pgCalls: string[] = [];
      const baseStore = mod.createPostgresSessionStore((async (strings: TemplateStringsArray) => {
        pgCalls.push(strings.join(" ").replace(/\s+/g, " ").trim());
        return [
          {
            user_id: "900000000000001002",
            username: "synth-member",
            avatar: null,
            member: true,
            moderator: false,
            status_hash: expectedHash,
            role_recheck_due: false,
          },
        ];
      }) as unknown as Sql);
      const statusHashSpy = vi.fn(baseStore.statusHash);
      const sessionStore = { ...baseStore, statusHash: statusHashSpy };

      const dbQueries: string[] = [];
      const db = drizzle(async (query: string) => {
        dbQueries.push(query);
        if (query.includes("own_review")) {
          return {
            rows: [[null, null, null, null, null, null, "r-own", 4, "Mine", "pending"]],
          };
        }
        return { rows: [["r-own", 4, "Mine", "pending"]] };
      });

      Object.assign(
        ((globalThis as Record<string, unknown>)[ENV_KEY] as { env: Record<string, unknown> }).env,
        {
          IGDB_GAMES_ENABLED: "true",
          GAME_REVIEWS_ENABLED: "true",
          SESSION_SECRET: secret,
          ADMIN_DB: db,
          SESSION_STORE: sessionStore,
        },
      );

      const req = new Request("https://next.example.test/games/drift-vale", {
        headers: { cookie },
      });
      const cachedPublic = {
        score: { average: 5, count: 3 },
        reviews: [
          { id: "r-pub", rating: 5, body: "Public", createdAt: "2026-12-01T00:00:00.000Z" },
        ],
      };
      const res = await mod.gameReviewsFor(req, "drift-vale", { cachedPublic });
      expect(statusHashSpy).not.toHaveBeenCalled();
      expect(pgCalls).toHaveLength(1);
      expect(res).toEqual({
        ...cachedPublic,
        writer: true,
        own: { id: "r-own", rating: 4, body: "Mine", status: "pending" },
      });
      expect(dbQueries).toHaveLength(1);
      expect(dbQueries[0]).not.toContain("count(*) OVER ()");

      const guestRes = await mod.gameReviewsFor(
        new Request("https://next.example.test/games/drift-vale"),
        "drift-vale",
        { cachedPublic },
      );
      expect(guestRes).toEqual({ ...cachedPublic, writer: false, own: null });
      expect(dbQueries).toHaveLength(1);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
      delete (globalThis as Record<string, unknown>)[ENV_KEY];
    }
  });
});
