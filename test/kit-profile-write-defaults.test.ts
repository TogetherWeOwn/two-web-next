import { expect, it } from "vitest";
import { createMemorySessionStore } from "../src/sessions";
import { cookieFor, env, MODERATOR, seed, SUBJECT } from "./helpers/member-data";
import { createMemberDataFixture } from "./helpers/member-data-db";
import site from "./helpers/site-app";

it.skipIf(!process.env.DATABASE_URL)(
  "keeps native drafts and saved profile changes across a rollback",
  async () => {
    const fixture = await createMemberDataFixture(process.env.DATABASE_URL!);
    try {
      await seed(fixture.db);
      const store = createMemorySessionStore();
      const cookie = await cookieFor(store, SUBJECT);
      const moderator = await cookieFor(store, MODERATOR);
      const canonical = "/members/" + SUBJECT.userId;
      const saved = async () => {
        const [row] =
          await fixture.client`select bio from profiles where user_id = ${SUBJECT.userId}`;
        return row!.bio;
      };
      let last = await saved();
      for (const [path, flag] of [
        [canonical, undefined],
        [canonical, "false"],
        [canonical, "true"],
        [canonical.replace("members/1", "mem%62ers/%31"), undefined],
        [canonical.replace("members/1", "mem%62ers/%31"), "false"],
      ] as const) {
        const write = async (
          method: "PATCH" | "POST",
          bio: string,
          timezone = "UTC",
          actor = cookie,
        ) => {
          const form = method === "POST";
          const data = {
            bio,
            timezone,
            games_text: "Chess",
            website: "",
            formOpenedAt: String(Date.now() - 3000),
          };
          const response = await site.request(
            path,
            {
              method,
              headers: {
                cookie: actor,
                origin: env.APP_URL,
                accept: form ? "text/html" : "application/json",
                ...(!form && { "content-type": "application/json" }),
              },
              body: form
                ? new URLSearchParams({ _method: "PATCH", ...data })
                : JSON.stringify(data),
            },
            { ...env, SESSION_STORE: store, ADMIN_DB: fixture.db, KIT_ROUTE_PROFILE_WRITES: flag },
          );
          expect(response.headers.get("x-two-renderer")).toBe(flag === "false" ? null : "kit");
          return response;
        };
        const rejected = await write("POST", "Unpublished edit", "Bad/Zone");
        expect(rejected.status).toBe(422);
        expect(await rejected.text()).toContain("Unpublished edit");
        expect((await write("PATCH", "Other user", "UTC", moderator)).status).toBe(403);
        expect(await saved()).toBe(last);
        const accepted = await write("POST", "Native save " + flag);
        expect(accepted.status).toBe(303);
        expect(accepted.headers.get("location")).toBe(canonical);
        expect(await saved()).toBe("Native save " + flag);
        last = "JSON save " + flag;
        const patch = await write("PATCH", last);
        expect(patch.status).toBe(200);
        expect(await patch.json()).toMatchObject({ saved: true });
        expect(await saved()).toBe(last);
      }
    } finally {
      await fixture.dispose();
    }
  },
);
