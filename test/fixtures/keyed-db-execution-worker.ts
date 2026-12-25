import { Column, eq, getTableName, is } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { requestContext } from "../../src/http/context";
import type { Env } from "../../src/env";
import { memberReadDb } from "../../src/db/member-reads";
import { events, rsvps } from "../../src/db/admin-schema";
import type { Db } from "../../src/db/index";
import type { SelectedField } from "../../src/db/read-classification";
import { joinAttempts, profiles, users } from "../../src/db/schema";
import {
  bufferedMemberText,
  keyedMemberRead,
  memberReadBoundary,
  nonSensitiveRead,
} from "../../src/member-reads";
import type { AccessEntry } from "../../src/access-log";

const viewer = "100000000000000102";
const subject = "100000000000000101";
async function fetch(request: Request, env: Env) {
  const mode = new URL(request.url).pathname.slice(1);
  let executions = 0;
  const entries: AccessEntry[] = [];
  const raw = drizzle.mock();
  const session = (
    raw as unknown as {
      session: { prepareQuery: (query: unknown, fields?: SelectedField[]) => unknown };
    }
  ).session;
  session.prepareQuery = (_, fields) => ({
    setToken() {
      return this;
    },
    execute: async () => {
      executions++;
      const row: Record<string, unknown> = {};
      for (const { path, field } of fields ?? []) {
        if (!is(field, Column)) throw new Error("Unsupported fixture field");
        const owner = ["id", "discord_id", "user_id"].includes(field.name);
        const value = owner
          ? mode.endsWith("-null")
            ? null
            : mode === "join-undefined"
              ? undefined
              : mode === "join-invalid"
                ? "invalid-owner"
                : getTableName(field.table) === "users" && mode.startsWith("alias")
                  ? viewer
                  : subject
          : "workerd-private-name";
        let target = row;
        for (const part of path.slice(0, -1))
          target = (target[part] ??= {}) as Record<string, unknown>;
        target[path.at(-1)!] = value;
      }
      return fields?.length ? [row] : [{ count: "1" }];
    },
  });
  const db = memberReadDb(raw as unknown as Db);
  const query = db
    .select({ id: users.id, name: users.username })
    .from(users)
    .where(eq(users.id, subject));
  const prepared = query.prepare("prebuilt_workerd");
  const count = db.$count(users, eq(users.id, subject));
  const ctx = requestContext(request, { env });
  await memberReadBoundary(
    ctx,
    { viewer, resource: "member", action: "list", route: "fixture.existing" },
    async (entry) => {
      entries.push(entry);
      return true;
    },
    async () => {
      if (mode.startsWith("prebuilt")) {
        const read = () => (mode.includes("prepared") ? prepared.execute() : query);
        await (mode.endsWith("keyed") ? keyedMemberRead(read) : read());
      } else if (mode.startsWith("join-")) {
        const table = mode === "join-alias-null" ? alias(joinAttempts, "attempt") : joinAttempts;
        await keyedMemberRead(() =>
          db
            .select({
              trace: table.requestId,
              ...(mode === "join-missing" ? {} : { owner: table.discordId }),
            })
            .from(table),
        );
      } else if (mode === "users-null") {
        await keyedMemberRead(() =>
          db.select({ owner: users.id, name: users.username }).from(users),
        );
      } else if (mode === "profiles-null") {
        await keyedMemberRead(() =>
          db.select({ owner: profiles.userId, bio: profiles.bio }).from(profiles),
        );
      } else if (mode === "rsvps-null") {
        await keyedMemberRead(() =>
          db.select({ owner: rsvps.userId, status: rsvps.status }).from(rsvps),
        );
      } else if (mode.startsWith("alias")) {
        const other = alias(users, "other");
        await keyedMemberRead(() =>
          db
            .select({
              viewerId: users.id,
              name: other.username,
              ...(mode === "alias-owned" ? { otherId: other.id } : {}),
            })
            .from(users)
            .innerJoin(other, eq(other.id, subject))
            .where(eq(users.id, viewer)),
        );
      } else if (mode === "cte") {
        const change = db
          .$with("change")
          .as(db.update(events).set({ title: "mutated" }).returning({ id: events.id }));
        await nonSensitiveRead("events", () => db.with(change).select().from(events));
      } else if (mode === "count") {
        await count;
      }
      bufferedMemberText(ctx, "workerd-private-name");
    },
  );
  const response = ctx.res;
  const copy = new Response(response.body, response);
  copy.headers.set("x-fixture-executions", String(executions));
  copy.headers.set("x-fixture-audit", JSON.stringify(entries));
  return copy;
}
export default { fetch };
