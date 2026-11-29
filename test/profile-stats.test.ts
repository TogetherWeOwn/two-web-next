import { PgDialect, type PgSession } from "drizzle-orm/pg-core";
import { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { serializeSigned } from "hono/utils/cookie";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/index";
import type { EnvWithAdminDb } from "../src/admin/db";
import type { AccessEntry } from "../src/access-log";
import { readKitVoiceSeeding } from "../src/profiles/kit-voice-stats";
import { profilesApp, type ProfileDeps } from "../src/profiles/routes";
import {
  MEMBER_MILESTONES_CAP,
  MEMBER_STATS_BUDGET_MS,
  memberStatsWithBudget,
  readMemberStats,
  readOwnedMemberStats,
} from "../src/profiles/stats";
import { createMemoryProfileStore } from "../src/profiles/store";
import { createMemorySessionStore, hashToken, newSessionToken } from "../src/sessions";

const MEMBER = "100000000000000001";
const VIEWER = "100000000000000002";
const SECRET = "profile-stats-local-fixture-secret-32-bytes";
const env: EnvWithAdminDb = {
  APP_URL: "https://next.example.test",
  SESSION_SECRET: SECRET,
  DISCORD_CLIENT_ID: "fixture",
  DISCORD_CLIENT_SECRET: "fixture",
  DISCORD_GUILD_ID: "fixture",
  DISCORD_BOT_TOKEN: "fixture",
  DISCORD_INVITE_URL: "https://discord.gg/fixture",
};
const fullMember = {
  member_id: MEMBER,
  joined_at: "2025-01-01T00:00:00Z",
  tenure_days: "637",
  rank_key: "community_regular",
  is_current_member: true,
};
const milestones = [
  {
    member_id: MEMBER,
    milestone: "first_event",
    occurred_at: "2026-09-29T19:00:00Z",
    detail: "Chess <script>alert(1)</script>",
  },
  { member_id: MEMBER, milestone: "joined", occurred_at: "2025-01-01T00:00:00Z", detail: null },
];
const seedingRow = {
  member_id: MEMBER,
  rooms_sparked_season: "12",
  current_streak_days: 0,
  is_founding_regular: true,
};

function fixture(
  memberRows: Record<string, unknown>[] = [fullMember],
  milestoneRows: Record<string, unknown>[] = milestones,
) {
  const execute = vi.fn().mockResolvedValueOnce(memberRows).mockResolvedValueOnce(milestoneRows);
  // Local results still pass through Drizzle compilation/prepareQuery, so the
  // production observer verifies the exact SQL projection in route tests.
  const session = {
    prepareQuery: (query: unknown) => ({ execute: () => execute(query) }),
  } as unknown as PgSession;
  const db = new PostgresJsDatabase(new PgDialect(), session, undefined) as Db;
  db.execute = db.execute.bind(db);
  return { db, execute };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("readMemberStats (local SQL-result fixtures)", () => {
  it("reads both bot-owned views with a bound member id and newest-first milestones", async () => {
    const { db, execute } = fixture();
    expect(await readMemberStats(db, MEMBER)).toEqual({
      joinedAt: new Date(fullMember.joined_at),
      tenureDays: 637,
      rankKey: "community_regular",
      isCurrentMember: true,
      milestonesTruncated: false,
      milestones: milestones.map((row) => ({
        type: row.milestone,
        occurredAt: new Date(row.occurred_at),
        detail: row.detail,
      })),
    });
    const queries = execute.mock.calls.map(
      ([query]) => query as { sql: string; params: unknown[] },
    );
    expect(queries[0]!.sql).toContain("from web_v1.members where member_id = $1 limit 1");
    expect(queries[1]!.sql).toContain("where member_id = $1 order by occurred_at desc");
    expect(queries.map((query) => query.params)).toEqual([[MEMBER], [MEMBER]]);
  });

  it.each([
    ["2026-01-04T23:59:59.999Z", "2025-Q4"],
    ["2026-01-05T00:00:00.000Z", "2026-Q1"],
    ["2026-07-05T23:59:59.999Z", "2026-Q2"],
    ["2026-07-06T00:00:00.000Z", "2026-Q3"],
  ])("binds the bot's UTC season at %s", async (now, season) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    const { db, execute } = fixture();
    execute.mockResolvedValueOnce([seedingRow]);
    const stats = await readMemberStats(db, MEMBER, undefined, undefined, readKitVoiceSeeding);
    expect(execute.mock.calls[2]?.[0]).toMatchObject({
      sql: expect.stringContaining("where member_id = $1 and season_id = $2 limit 1"),
      params: [MEMBER, season],
    });
    expect(stats?.voiceSeeding).toEqual({
      roomsSparked: 12,
      streakDays: 0,
      isFoundingRegular: true,
    });
  });

  it("keeps earlier stats when the voice seeding view is missing", async () => {
    const { db, execute } = fixture();
    execute.mockRejectedValueOnce(
      Object.assign(new Error("private driver detail"), { code: "42P01" }),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stats = await readMemberStats(db, MEMBER, undefined, undefined, readKitVoiceSeeding);
    expect(stats?.rankKey).toBe("community_regular");
    expect(stats?.milestones).toHaveLength(2);
    expect(stats).not.toHaveProperty("voiceSeeding");
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Member voice seeding unavailable; keeping other stats.",
      { exception: "Error", aborted: false },
    );
  });

  it("caps an over-cap milestone list at the pinned cap and marks it truncated", async () => {
    // Fixture returns rows as-is (SQL ordering happens in the real DB), so feed
    // newest-first like the ordered query would: the probe row is the oldest.
    const rows = Array.from({ length: MEMBER_MILESTONES_CAP + 1 }, (_, i) => {
      const n = MEMBER_MILESTONES_CAP - i;
      return {
        member_id: MEMBER,
        milestone: `m${String(n).padStart(3, "0")}`,
        occurred_at: new Date(Date.UTC(2025, 0, 1) + n * 86_400_000).toISOString(),
        detail: null,
      };
    });
    const { db, execute } = fixture([fullMember], rows);
    const stats = await readMemberStats(db, MEMBER);
    expect(stats?.milestones).toHaveLength(MEMBER_MILESTONES_CAP);
    expect(stats?.milestonesTruncated).toBe(true);
    // The extra oldest row proves the SQL probed past the cap.
    expect(stats?.milestones[0]?.type).toBe(`m${String(MEMBER_MILESTONES_CAP).padStart(3, "0")}`);
    expect(stats?.milestones.at(-1)?.type).toBe("m001");
    const queries = execute.mock.calls.map(
      ([query]) => query as { sql: string; params: unknown[] },
    );
    expect(queries[1]!.sql).toContain("limit 101");
  });

  it("returns no block for no row, without reading milestones", async () => {
    const { db, execute } = fixture([]);
    expect(await readMemberStats(db, MEMBER)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await readMemberStats(null, MEMBER)).toBeNull();
  });

  it.each(["42P01", "08006"])(
    "never throws for a missing view or DB failure (%s), and logs no error details",
    async (code) => {
      const { db, execute } = fixture();
      execute
        .mockReset()
        .mockRejectedValue(Object.assign(new Error(`postgres://secret@host/${MEMBER}`), { code }));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const stats = await readMemberStats(db, MEMBER);
      expect(stats).toMatchObject({
        joinedAt: null,
        tenureDays: null,
        rankKey: null,
        milestones: [],
        membershipUnavailable: true,
      });
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret|postgres|100000000000000001/);
    },
  );

  it("keeps membership facts when only the milestones view is missing", async () => {
    const { db, execute } = fixture();
    execute
      .mockReset()
      .mockResolvedValueOnce([fullMember])
      .mockRejectedValueOnce(new Error("missing milestones view"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const stats = await readMemberStats(db, MEMBER);
    expect(stats).toMatchObject({
      joinedAt: new Date(fullMember.joined_at),
      tenureDays: 637,
      rankKey: "community_regular",
      isCurrentMember: true,
      milestones: [],
      milestonesTruncated: false,
      milestonesUnavailable: true,
    });
  });

  it("does not start milestones after a member query outlives the budget", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db, execute } = fixture();
    let finish!: (rows: Record<string, unknown>[]) => void;
    execute.mockReset().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = readMemberStats(db, MEMBER);
    await vi.advanceTimersByTimeAsync(MEMBER_STATS_BUDGET_MS);
    const stats = await pending;
    expect(stats).toMatchObject({
      joinedAt: null,
      tenureDays: null,
      rankKey: null,
      milestones: [],
      membershipUnavailable: true,
    });
    finish([fullMember]);
    await vi.advanceTimersByTimeAsync(0);
    expect(execute).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels an owned client's stalled milestone query at the shared deadline", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { db, execute } = fixture();
    let rejectQuery!: (error: Error) => void;
    execute
      .mockReset()
      .mockResolvedValueOnce([fullMember])
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectQuery = reject;
          }),
      );
    const end = vi.fn().mockImplementation(async () => {
      rejectQuery(new Error("CONNECTION_DESTROYED"));
    });
    const owned = { ...db, $client: { end } } as unknown as Db;
    const pending = memberStatsWithBudget(
      (id, signal) => readOwnedMemberStats(owned, id, signal),
      MEMBER,
    );
    await vi.advanceTimersByTimeAsync(MEMBER_STATS_BUDGET_MS - 1);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const stats = await pending;
    expect(stats).toMatchObject({
      joinedAt: new Date(fullMember.joined_at),
      tenureDays: 637,
      rankKey: "community_regular",
      isCurrentMember: true,
      milestones: [],
      milestonesTruncated: false,
      milestonesUnavailable: true,
    });
    expect(end).toHaveBeenCalledExactlyOnceWith({ timeout: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["success", "no row", "error", "already aborted"])(
    "closes owned clients after %s",
    async (outcome) => {
      const { db, execute } = fixture(outcome === "no row" ? [] : [fullMember]);
      if (outcome === "error") execute.mockReset().mockRejectedValue(new Error("DB down"));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const end = vi.fn().mockResolvedValue(undefined);
      const controller = new AbortController();
      if (outcome === "already aborted") controller.abort();
      const pending = readOwnedMemberStats(
        { ...db, $client: { end } } as unknown as Db,
        MEMBER,
        controller.signal,
      );
      if (outcome === "already aborted") await expect(pending).rejects.toThrow();
      else if (outcome === "error")
        expect(await pending).toMatchObject({
          joinedAt: null,
          tenureDays: null,
          rankKey: null,
          milestones: [],
          membershipUnavailable: true,
        });
      else
        expect(await pending).toEqual(
          outcome === "success" ? expect.objectContaining({ rankKey: "community_regular" }) : null,
        );
      expect(end).toHaveBeenCalledExactlyOnceWith({ timeout: 0 });
      if (outcome === "already aborted") expect(execute).not.toHaveBeenCalled();
    },
  );

  it("normalizes nullable/malformed fields, zero days, former members and bad milestone dates", async () => {
    const { db } = fixture(
      [
        {
          ...fullMember,
          joined_at: "bad-date",
          tenure_days: 0,
          rank_key: "",
          is_current_member: false,
        },
      ],
      [
        { milestone: "ignored", occurred_at: "bad-date", detail: null },
        { milestone: "joined", occurred_at: new Date("2025-01-01T00:00:00Z"), detail: "" },
      ],
    );
    expect(await readMemberStats(db, MEMBER)).toEqual({
      joinedAt: null,
      tenureDays: 0,
      rankKey: null,
      isCurrentMember: false,
      milestonesTruncated: false,
      milestones: [{ type: "joined", occurredAt: new Date("2025-01-01T00:00:00Z"), detail: null }],
    });
    const missing = fixture([{ joined_at: null, tenure_days: null, rank_key: null }], []);
    expect(await readMemberStats(missing.db, MEMBER)).toMatchObject({
      joinedAt: null,
      tenureDays: null,
      rankKey: null,
      milestones: [],
    });
  });
});

async function harness(db: Db, deps: Pick<ProfileDeps, "stats"> = {}) {
  const sessions = createMemorySessionStore();
  const log: AccessEntry[] = [];
  const app = profilesApp({
    ...deps,
    sessionStore: sessions,
    throttle: async () => ({ limited: false }),
    store: createMemoryProfileStore([
      {
        id: MEMBER,
        username: "alice",
        avatar: null,
        bio: "Profile still here",
        games: [],
        timezone: null,
        joinedAt: new Date("2024-06-15T00:00:00Z"),
      },
    ]),
    accessLog: async (entry) => {
      if (entry.viewerUserId === MEMBER) return false;
      log.push(entry);
      return true;
    },
  });
  const cookieFor = async (id = VIEWER, member = true) => {
    const token = newSessionToken();
    await sessions.create({
      tokenHash: await hashToken(token),
      userId: id,
      username: "fixture",
      avatar: null,
      member,
      moderator: false,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    return (
      await serializeSigned("__Host-two_session", token, SECRET, {
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      })
    ).split(";")[0]!;
  };
  return { app, log, cookieFor, bindings: { ...env, ADMIN_DB: db } };
}

describe("profile stats route wiring (local fixtures, no external DB)", () => {
  it("renders full stats and escaped milestones; the same profile subject covers the stats read", async () => {
    const { db } = fixture();
    const { app, log, cookieFor, bindings } = await harness(db);
    const res = await app.request(
      `/members/${MEMBER}`,
      { headers: { cookie: await cookieFor() } },
      bindings,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-testid="profile-stats"');
    expect(html).toContain("Community Regular");
    expect(html).toContain("637 days");
    expect(html).toContain("1 Jan 2025");
    expect(html).toContain("Current member");
    expect(html).toContain('<dl class="profile-stats-grid">');
    expect(html).toContain("<dt>Milestones</dt><dd>2</dd>");
    expect(html.indexOf("<strong>First Event</strong>")).toBeLessThan(
      html.indexOf("<strong>Joined</strong>"),
    );
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      subjectUserIds: [MEMBER],
      viewerUserId: VIEWER,
      route: "profiles.show",
    });
  });

  it("marks an over-cap milestone list as truncated instead of reporting the cap as a total", async () => {
    const rows = Array.from({ length: MEMBER_MILESTONES_CAP + 1 }, (_, i) => ({
      member_id: MEMBER,
      milestone: `m${String(i).padStart(3, "0")}`,
      occurred_at: new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString(),
      detail: null,
    }));
    const { db } = fixture([fullMember], rows);
    const { app, cookieFor, bindings } = await harness(db);
    const res = await app.request(
      `/members/${MEMBER}`,
      { headers: { cookie: await cookieFor() } },
      bindings,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`<dt>Milestones</dt><dd>${MEMBER_MILESTONES_CAP}+</dd>`);
    expect(html).not.toContain(`<dt>Milestones</dt><dd>${MEMBER_MILESTONES_CAP}</dd>`);
  });

  it.each([undefined, "invalid-owner", "123"])(
    "a missing/invalid milestone owner %s cannot hide behind the optional-stats fallback",
    async (owner) => {
      const { db } = fixture([fullMember], [{ ...milestones[0], member_id: owner }]);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { app, log, cookieFor, bindings } = await harness(db);
      const res = await app.request(
        `/members/${MEMBER}`,
        { headers: { cookie: await cookieFor() } },
        bindings,
      );
      expect(res.status).toBe(503);
      expect(await res.text()).not.toContain("Profile still here");
      expect(log).toHaveLength(0);
    },
  );

  it("refuses a malformed voice seeding owner inside the audit boundary", async () => {
    const { db, execute } = fixture();
    execute.mockResolvedValueOnce([{ ...seedingRow, member_id: "invalid-owner" }]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app, log, cookieFor, bindings } = await harness(db, {
      stats: (id, signal) => readMemberStats(db, id, signal, undefined, readKitVoiceSeeding),
    });
    const response = await app.request(
      `/members/${MEMBER}`,
      { headers: { cookie: await cookieFor() } },
      bindings,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(log).toHaveLength(0);
  });

  it("releases the audited profile when voice seeding stalls after earlier stats", async () => {
    const { db, execute } = fixture();
    let finish!: (rows: unknown[]) => void;
    let queryStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      queryStarted = resolve;
    });
    execute.mockImplementationOnce(() => {
      queryStarted();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const { app, log, cookieFor, bindings } = await harness(db, {
      stats: (id, signal) => readMemberStats(db, id, signal, undefined, readKitVoiceSeeding),
    });
    const cookie = await cookieFor();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    const pending = app.request(`/members/${MEMBER}`, { headers: { cookie } }, bindings);
    await started;
    await vi.advanceTimersByTimeAsync(MEMBER_STATS_BUDGET_MS);
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).toContain("<dt>Milestones</dt><dd>2</dd>");
    expect(execute).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledWith(
      "Member voice seeding unavailable; keeping other stats.",
      expect.objectContaining({ aborted: true }),
    );
    finish([{ ...seedingRow, member_id: VIEWER }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.map((entry) => entry.subjectUserIds)).toEqual([[MEMBER]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { rank: null, joined: null },
    { rank: "community_regular", joined: null },
    { rank: null, joined: fullMember.joined_at },
  ])(
    "keeps rank stats-only and preserves the joined fallback for partial stats ($rank / $joined)",
    async ({ rank, joined }) => {
      const { db } = fixture([{ ...fullMember, rank_key: rank, joined_at: joined }], []);
      const { app, cookieFor, bindings } = await harness(db);
      const res = await app.request(
        `/members/${MEMBER}`,
        { headers: { cookie: await cookieFor() } },
        bindings,
      );
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(html).toContain('data-testid="profile-stats"');
      if (rank) expect(html).toContain("Community Regular");
      else expect(html).not.toContain('data-testid="profile-rank"');
      expect(html).toContain(joined ? "1 Jan 2025" : "Joined June 2024");
      expect(html.match(/data-testid="profile-rank"/g) ?? []).toHaveLength(rank ? 1 : 0);
      expect(html.match(/data-testid="profile-joined"/g)).toHaveLength(1);
    },
  );

  it.each(["stalled milestones", "throwing source"])(
    "refuses unfinished SQL but tolerates an unavailable optional source: %s",
    async (failure) => {
      const { db, execute } = fixture();
      let signalSeen: AbortSignal | undefined;
      let queryStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        queryStarted = resolve;
      });
      const deps =
        failure === "throwing source"
          ? {
              stats: async (_id: string, signal: AbortSignal) => {
                signalSeen = signal;
                queryStarted();
                throw new Error("source down");
              },
            }
          : {};
      if (failure === "stalled milestones")
        execute
          .mockReset()
          .mockResolvedValueOnce([fullMember])
          .mockImplementationOnce(() => {
            queryStarted();
            return new Promise(() => {});
          });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { app, log, cookieFor, bindings } = await harness(db, deps);
      const cookie = await cookieFor();
      vi.useFakeTimers();
      const pending = app.request(`/members/${MEMBER}`, { headers: { cookie } }, bindings);
      await started;
      await vi.advanceTimersByTimeAsync(MEMBER_STATS_BUDGET_MS);
      const res = await pending;
      const unfinished = failure === "stalled milestones";
      expect(res.status).toBe(unfinished ? 503 : 200);
      const html = await res.text();
      if (unfinished) expect(html).not.toContain("Profile still here");
      else expect(html).toContain("Profile still here");
      if (unfinished) expect(html).not.toContain('data-testid="profile-stats"');
      else {
        expect(html).toContain('data-testid="profile-stats"');
        expect(html).toMatch(/unavailable/i);
      }
      expect(log).toHaveLength(unfinished ? 0 : 1);
      if (!unfinished) expect(log[0]?.subjectUserIds).toEqual([MEMBER]);
      if (signalSeen) expect(signalSeen.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["full stats", "missing view"])(
    "preserves stats and submitted inputs on an invalid plain form with %s",
    async (outcome) => {
      const { db, execute } = fixture();
      if (outcome === "missing view") execute.mockReset().mockRejectedValue(new Error("42P01"));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { app, log, cookieFor, bindings } = await harness(db);
      const res = await app.request(
        `/members/${MEMBER}`,
        {
          method: "POST",
          headers: {
            cookie: await cookieFor(MEMBER),
            "content-type": "application/x-www-form-urlencoded",
            origin: env.APP_URL,
          },
          body: new URLSearchParams({
            _method: "PATCH",
            bio: "New <bio>",
            games_text: "Chess\nGo",
            timezone: "Invalid/Zone",
          }),
        },
        bindings,
      );
      const html = await res.text();
      expect(res.status).toBe(422);
      expect(html).toContain("Choose a valid IANA timezone");
      expect(html).toContain("New &lt;bio&gt;");
      expect(html).toContain("Chess\nGo");
      expect(html).toContain('value="Invalid/Zone"');
      expect(html).toContain(outcome === "full stats" ? "1 Jan 2025" : "Joined June 2024");
      expect(html).toContain('data-testid="profile-stats"');
      if (outcome === "missing view") {
        expect(html).toMatch(/unavailable/i);
        expect(html).toMatch(/unsaved|draft|discard/i);
      }
      expect(log).toHaveLength(0);
    },
  );

  it("renders stats on /profile too, without logging the owner as a subject", async () => {
    const { db } = fixture([{ ...fullMember, tenure_days: 1, is_current_member: false }], []);
    const { app, log, cookieFor, bindings } = await harness(db);
    const res = await app.request(
      "/profile",
      { headers: { cookie: await cookieFor(MEMBER) } },
      bindings,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("1 day</dd>");
    expect(html).toContain("Former member");
    expect(html).toContain("No milestones yet.");
    expect(log).toHaveLength(0);
  });

  it("keeps the page 200 and hides the block for an absent member row", async () => {
    const { db } = fixture([]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app, log, cookieFor, bindings } = await harness(db);
    const res = await app.request(
      `/members/${MEMBER}`,
      { headers: { cookie: await cookieFor() } },
      bindings,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Profile still here");
    expect(html).not.toContain('data-testid="profile-stats"');
    expect(html).not.toMatch(/unavailable/i);
    expect(log).toHaveLength(1);
  });

  it.each(["missing view", "DB error", "missing milestones"])(
    "keeps the page 200 and shows unavailable for %s",
    async (failure) => {
      const { db, execute } = fixture([]);
      if (failure === "missing milestones")
        execute
          .mockReset()
          .mockResolvedValueOnce([fullMember])
          .mockRejectedValueOnce(new Error("42P01"));
      else execute.mockReset().mockRejectedValue(new Error(failure));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { app, log, cookieFor, bindings } = await harness(db);
      const res = await app.request(
        `/members/${MEMBER}`,
        { headers: { cookie: await cookieFor() } },
        bindings,
      );
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Profile still here");
      expect(html).toContain('data-testid="profile-stats"');
      expect(html).toMatch(/unavailable/i);
      if (failure === "missing milestones") {
        expect(html).toContain("Community Regular");
        expect(html).toContain("1 Jan 2025");
      } else {
        expect(html).not.toContain("Community Regular");
      }
      expect(log).toHaveLength(1);
    },
  );

  it("guests, non-members and unknown profiles never reach the stats reader", async () => {
    const { db, execute } = fixture();
    const { app, log, cookieFor, bindings } = await harness(db);
    for (const path of ["/profile", `/members/${MEMBER}`]) {
      const guest = await app.request(path, {}, bindings);
      expect(guest.status).toBe(302);
      expect(await guest.text()).not.toContain("Community Regular");
      expect(
        (await app.request(path, { headers: { cookie: await cookieFor(VIEWER, false) } }, bindings))
          .status,
      ).toBe(403);
    }
    expect(
      (
        await app.request(
          "/members/999999999999999999",
          { headers: { cookie: await cookieFor() } },
          bindings,
        )
      ).status,
    ).toBe(404);
    expect(execute).not.toHaveBeenCalled();
    expect(log).toHaveLength(0);
  });

  it("still refuses stats exposure when the existing access-log sink fails", async () => {
    const { db } = fixture();
    const sessions = createMemorySessionStore();
    const token = newSessionToken();
    await sessions.create({
      tokenHash: await hashToken(token),
      userId: VIEWER,
      username: "fixture",
      avatar: null,
      member: true,
      moderator: false,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const cookie = (
      await serializeSigned("__Host-two_session", token, SECRET, { path: "/", secure: true })
    ).split(";")[0]!;
    const app = profilesApp({
      sessionStore: sessions,
      store: createMemoryProfileStore([
        { id: MEMBER, username: "alice", avatar: null, bio: null, games: [], timezone: null },
      ]),
      accessLog: async () => {
        throw new Error("sink down");
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await app.request(
      `/members/${MEMBER}`,
      { headers: { cookie } },
      { ...env, ADMIN_DB: db },
    );
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("Community Regular");
  });
});
