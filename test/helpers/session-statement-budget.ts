import { serializeSigned } from "./signed-cookie.mjs";
import { beforeAll, describe, expect, it } from "vitest";
import type { Env } from "../../src/env";
import { AUTH_STATUS_COOKIE } from "../../src/http/auth-status";
import { readSession } from "../../src/http/session";
import {
  kitAdminRenewalFor,
  kitAuthStatusCookieFor,
  kitDocumentRotationFor,
  kitEventsRenewalFor,
  kitEventsSessionFor,
  kitSessionBridge,
  resolveRequestSession,
} from "../../src/kit-session";
import { SESSION_COOKIE } from "../../src/session-cookie";
import {
  createPostgresSessionStore,
  hashToken,
  newSessionToken,
  type SessionStore,
  type Sql,
  sessionReadFacts,
} from "../../src/sessions";

const SECRET = "test-session-secret-at-least-32-bytes-long";
const ENV = {
  SESSION_SECRET: SECRET,
  DISCORD_GUILD_ID: "1",
  DISCORD_BOT_TOKEN: "bot",
  DISCORD_MODERATOR_ROLE_IDS: "",
} as unknown as Env;

export function sessionStatementBudget(sqlOf: () => Sql) {
  describe("session path database statements", () => {
    let sql: Sql;
    let statements = 0;
    let store: SessionStore;
    beforeAll(() => {
      sql = sqlOf();
      const counted = ((strings: TemplateStringsArray, ...values: unknown[]) => {
        statements++;
        return sql(strings, ...values);
      }) as Sql;
      counted.unsafe = (query) => {
        statements++;
        return sql.unsafe(query);
      };
      store = createPostgresSessionStore(counted);
    });

    const seed = async (bits = { member: true, moderator: true }) => {
      const token = newSessionToken();
      const tokenHash = await hashToken(token);
      await store.create({
        tokenHash,
        userId: "42",
        username: "Rick",
        avatar: null,
        ...bits,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      statements = 0;
      acquisitions = 0;
      return { token, tokenHash };
    };
    const event = async (token: string, path = "/admin") => {
      const cookie = (
        await serializeSigned(SESSION_COOKIE, token, SECRET, { path: "/", secure: true })
      ).split(";")[0]!;
      const request = new Request(`https://next.example.test${path}`, { headers: { cookie } });
      return { request, url: new URL(request.url), route: { id: path }, locals: {} };
    };
    let acquisitions = 0;
    const env = Object.defineProperty({ ...ENV }, "SESSION_STORE", {
      get: () => {
        acquisitions++;
        return store;
      },
    }) as Env;

    it("reads the row, lineage key and role cadence in one statement", async () => {
      const { tokenHash } = await seed();
      const row = await store.get(tokenHash);
      expect(statements).toBe(1);
      expect(sessionReadFacts(row!, tokenHash)).toEqual({
        statusHash: tokenHash,
        roleRecheckDue: false,
      });
      await sql`update web_sessions set roles_checked_at = now() - interval '1 hour'`;
      expect(sessionReadFacts((await store.get(tokenHash))!, tokenHash)?.roleRecheckDue).toBe(true);
      expect(sessionReadFacts(row!, "other")).toBeNull();
    });

    it("reads predecessor grace only after a live miss, with no key and no recheck", async () => {
      const { tokenHash } = await seed();
      const successor = await hashToken(newSessionToken());
      const row = (await store.get(tokenHash))!;
      expect(
        await store.rotate(tokenHash, {
          ...row,
          tokenHash: successor,
          expiresAt: new Date(Date.now() + 3600_000),
        }),
      ).toBe(true);
      statements = 0;
      const grace = await store.get(tokenHash);
      expect(statements).toBe(2);
      expect(grace).toMatchObject({ userId: "42", moderator: true });
      expect(sessionReadFacts(grace!, tokenHash)).toEqual({
        statusHash: null,
        roleRecheckDue: false,
      });
    });

    it("decides a signed-in privileged Kit request in one statement", async () => {
      const { token } = await seed();
      const decision = await resolveRequestSession((await event(token)).request, {
        sessionSecret: SECRET,
        store,
        roleRecheck: {
          guildId: "1",
          botToken: "bot",
          moderatorRoleIds: [],
          qaFixturesExempt: false,
        },
      });
      expect(decision.status).toBe("authenticated");
      expect(statements).toBe(1);
    });

    it("renews a Hono page view in two statements and keeps the lineage key", async () => {
      const { token, tokenHash } = await seed();
      const read = await readSession(token, ENV, async () => store, true);
      expect(read?.renewal?.statusKey).toBe(tokenHash);
      expect(statements).toBe(2);
    });

    it("returns both calendar cookies with one session read and one rotation", async () => {
      const { token, tokenHash } = await seed();
      const page = await event(token, "/events");
      const status = await serializeSigned(AUTH_STATUS_COOKIE, tokenHash, SECRET, {
        path: "/",
        secure: true,
      });
      page.request.headers.set(
        "cookie",
        `${page.request.headers.get("cookie")}; ${status.split(";")[0]}`,
      );
      expect(await kitEventsSessionFor(env)(page.request)).toMatchObject({ moderator: true });
      const cookies = await kitEventsRenewalFor(env)(page);
      expect(cookies).toEqual([
        expect.stringContaining(`${SESSION_COOKIE}=`),
        expect.stringContaining(`${AUTH_STATUS_COOKIE}=${tokenHash}.`),
      ]);
      expect(statements).toBe(2);
      expect(acquisitions).toBe(1);
    });

    it("serves a signed-in Kit home in three statements on one store", async () => {
      const { token, tokenHash } = await seed();
      const home = await event(token, "/");
      Object.assign(home.locals, await kitSessionBridge(env)(home));
      expect(await kitAuthStatusCookieFor(env)(home, true)).toContain(tokenHash);
      expect(await kitDocumentRotationFor(env)(home)).toContain(`${SESSION_COOKIE}=`);
      expect(statements).toBe(3);
      expect(acquisitions).toBe(1);
    });

    it("serves a Kit admin document with probe and renewal in four statements on one store", async () => {
      const { token, tokenHash } = await seed();
      const admin = await event(token);
      Object.assign(admin.locals, await kitSessionBridge(env)(admin));
      expect(await kitAuthStatusCookieFor(env)(admin)).toContain(tokenHash);
      expect(await kitAdminRenewalFor(env)(admin)).toContain(`${SESSION_COOKIE}=`);
      expect(statements).toBe(4);
      expect(acquisitions).toBe(1);
    });

    it("still reads a session on a schema without roles_checked_at, with no facts", async () => {
      await sql.unsafe("alter table web_sessions drop column roles_checked_at");
      try {
        await sql`insert into web_sessions (token_hash, user_id, username, member, moderator, expires_at)
      values ('pre-1033', '42', 'Rick', true, true, now() + interval '1 hour')`;
        const row = await store.get("pre-1033");
        expect(row).toEqual({
          userId: "42",
          username: "Rick",
          avatar: null,
          member: true,
          moderator: true,
        });
        expect(sessionReadFacts(row!, "pre-1033")).toBeNull();
      } finally {
        await sql.unsafe(
          "alter table web_sessions add column if not exists roles_checked_at timestamptz",
        );
      }
    });
  });
}
