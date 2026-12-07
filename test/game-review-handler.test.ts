import { describe, expect, it, vi } from "vitest";
import {
  handleGameReviewRequest,
  KIT_GAME_REVIEW_ROUTES,
  reviewWriter,
} from "../src/games/review-handler";
import { parseReviewInput, reviewSection } from "../src/games/reviews";
import { dispatchHookRequest } from "../src/route-ownership";

const ORIGIN = "https://next.example.test";
const env = { APP_URL: ORIGIN, GAME_REVIEWS_ENABLED: "true", IGDB_GAMES_ENABLED: "true" };
const REVIEW = "0f8fad5b-d9cb-469f-a165-70867728950e";
const ok = { rating: 5, body: " Great ", consent: true };

function setup(principal: string | 401 | 403 | 503 = "member-1") {
  const done = async () => true;
  const [save, remove, report] = [vi.fn(done), vi.fn(done), vi.fn(async () => false)];
  const store = { publicReviews: async () => ({ score: null, reviews: [] }), save, remove, report };
  const deps = { principal: vi.fn(async () => principal), store: async () => store as never };
  const send = (method: string, path: string, body?: unknown, headers: HeadersInit = {}) =>
    handleGameReviewRequest(
      new Request(`${ORIGIN}${path}`, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
      }),
      env,
      { ...deps, limitRequest: async () => null },
    );
  return { store, deps, send };
}

describe("game review API", () => {
  it("saves a consented review as pending, deletes it, and reports another", async () => {
    const { store, send } = setup();
    const saved = await send("PUT", "/game-reviews/hades", ok);
    expect([saved.status, saved.headers.get("cache-control")]).toEqual([200, "private, no-store"]);
    expect(await saved.json()).toEqual({ status: "pending" });
    expect(store.save).toHaveBeenCalledWith("member-1", "hades", { rating: 5, body: "Great" });
    expect((await send("DELETE", "/game-reviews/hades")).status).toBe(204);
    expect(store.remove).toHaveBeenCalledWith("member-1", "hades");
    const report = { review: REVIEW, reason: "spam" };
    expect((await send("POST", "/game-reviews/hades/reports", report)).status).toBe(204);
    expect(store.report).toHaveBeenCalledWith("member-1", "hades", REVIEW, "spam");
  });

  it("refuses before the session on a wrong flag, path, method, Origin or body", async () => {
    const { deps, send } = setup();
    const request = new Request(`${ORIGIN}/game-reviews/hades`, { method: "DELETE" });
    const off = { ...env, GAME_REVIEWS_ENABLED: "1" };
    expect((await handleGameReviewRequest(request, off, deps as never)).status).toBe(404);
    expect((await send("PUT", "/game-reviews/Hades", ok)).status).toBe(404);
    expect((await send("PATCH", "/game-reviews/hades", ok)).status).toBe(405);
    const head = await send("HEAD", "/game-reviews/hades");
    expect([head.status, await head.text()]).toEqual([200, ""]);
    expect((await send("GET", "/game-reviews/hades/reports")).status).toBe(405);
    const [evil, form] = [{ origin: "https://x.test" }, { "content-type": "text/plain" }];
    expect((await send("PUT", "/game-reviews/hades", ok, evil)).status).toBe(403);
    for (const [path, body, headers] of [
      ["/game-reviews/hades", ok, form],
      ["/game-reviews/hades", { rating: 5 }, {}],
      ["/game-reviews/hades/reports", { review: "1", reason: "spam" }, {}],
      ["/game-reviews/hades/reports", { review: REVIEW, reason: "meh" }, {}],
    ] as const) {
      const method = path.endsWith("/reports") ? "POST" : "PUT";
      expect((await send(method, path, body, headers)).status).toBe(400);
    }
    expect(deps.principal).not.toHaveBeenCalled();
  });

  it("writes only for a member holding the current bearer", async () => {
    const session = (member: boolean) => ({ userId: "member-1", member });
    const current = async () => "status-key";
    expect(await reviewWriter({ session: session(true), lineage: current })).toBe("member-1");
    expect(await reviewWriter({ session: session(true), lineage: async () => null })).toBe(401);
    expect(await reviewWriter({ session: session(false), lineage: current })).toBe(403);
    const { store, send } = setup(401);
    expect((await send("DELETE", "/game-reviews/hades")).status).toBe(401);
    expect(store.remove).not.toHaveBeenCalled();
  });

  it("parses only bounded, consented review input", () => {
    const base = { rating: 3, consent: true };
    expect(parseReviewInput({ ...base, body: " \n " })).toEqual({ rating: 3, body: null });
    const bad = [{ consent: "true" }, { rating: 4.5 }, { body: "x".repeat(2001) }, { body: "a\0" }];
    for (const extra of [...bad, { rating: 0 }, { author: "me" }])
      expect(parseReviewInput({ ...base, ...extra })).toBeNull();
  });

  it("routes only exact, unencoded review paths", () => {
    const matches = (raw: string, decoded = raw) =>
      KIT_GAME_REVIEW_ROUTES.filter((r) => r.dynamic.matches(raw, decoded)).map((r) => r.method);
    expect(matches("/game-reviews/hades")).toEqual(["GET", "PUT", "DELETE"]);
    expect(matches("/game-reviews/hades/reports")).toEqual(["POST"]);
    expect(matches("/game-reviews/hades/form")).toEqual(["POST"]);
    expect(matches("/game-reviews/hades/form/")).toEqual([]);
    expect(matches("/game-reviews/hades/%66orm", "/game-reviews/hades/form")).toEqual([]);
    expect(matches("/game-reviews/ha%64es", "/game-reviews/hades")).toEqual([]);
    for (const path of ["/game-reviews/hades/", "/game-reviews/a/b", "/games/hades"])
      expect(matches(path)).toEqual([]);
  });

  it("replays the no-JavaScript form as the JSON writes and redirects with the outcome", async () => {
    const { store, deps } = setup();
    const post = (fields: Record<string, string>, origin: string | null = ORIGIN, limit = null) =>
      handleGameReviewRequest(
        new Request(`${ORIGIN}/game-reviews/hades/form`, {
          method: "POST",
          body: new URLSearchParams(fields),
          headers: origin === null ? {} : { origin },
        }),
        env,
        { ...deps, limitRequest: async () => limit as Response | null },
      ).then((r) => [r.status, r.headers.get("location")]);
    const back = (outcome: string) => [303, `/games/hades?review=${outcome}#reviews`];
    const save = { action: "save", rating: "4", body: " Fun ", consent: "yes" };
    expect(await post(save)).toEqual(back("saved"));
    expect(store.save).toHaveBeenCalledWith("member-1", "hades", { rating: 4, body: "Fun" });
    for (const bad of [{ consent: "" }, { rating: "6" }, { rating: "" }, { action: "hide" }])
      expect(await post({ ...save, ...bad })).toEqual(back("400"));
    expect(await post(save, "https://x.test")).toEqual(back("403"));
    expect(await post(save, null)).toEqual(back("403"));
    expect(await post({})).toEqual(back("400"));
    // The 32 KiB form cap: "action=delete&pad=" is 18 bytes.
    expect(await post({ action: "delete", pad: "x".repeat(32_769 - 18) })).toEqual(back("400"));
    expect(deps.principal).toHaveBeenCalledTimes(1);
    expect(await post({ action: "delete", pad: "x".repeat(32_768 - 18) })).toEqual(back("deleted"));
    // Textareas send CRLF: 2,000 characters with one line break still fit.
    const text = (n: number) => `a\r\n${"b".repeat(n)}`;
    expect(await post({ ...save, body: text(1998) })).toEqual(back("saved"));
    expect(store.save).toHaveBeenLastCalledWith("member-1", "hades", {
      rating: 4,
      body: `a\n${"b".repeat(1998)}`,
    });
    expect(await post({ ...save, body: text(1999) })).toEqual(back("400"));
    const throttled = new Response(null, { status: 429 });
    const writes = store.save.mock.calls.length;
    expect(await post(save, ORIGIN, throttled as never)).toEqual(back("429"));
    expect(store.save).toHaveBeenCalledTimes(writes);
    expect(await post({ action: "delete" })).toEqual(back("deleted"));
    expect(store.remove).toHaveBeenCalledWith("member-1", "hades");
    expect(await post({ action: "report", review: REVIEW, reason: "abuse" })).toEqual(
      back("reported"),
    );
    expect(store.report).toHaveBeenCalledWith("member-1", "hades", REVIEW, "abuse");
    expect(await post({ action: "report", review: REVIEW, reason: "meh" })).toEqual(back("400"));
    const get = new Request(`${ORIGIN}/game-reviews/hades/form`);
    expect((await handleGameReviewRequest(get, env, deps as never)).status).toBe(405);
  });

  it("adds the caller's own review to the page only for a writing member", async () => {
    const feed = { score: null, reviews: [] };
    const own = { id: REVIEW, rating: 2, body: "Mine", status: "hidden" as const };
    const store = {
      publicReviews: vi.fn(async () => feed),
      memberReviews: vi.fn(async () => ({ ...feed, own })),
    };
    for (const visitor of [401, 403, 503])
      expect(await reviewSection(store, visitor, "hades")).toEqual({
        ...feed,
        writer: false,
        own: null,
      });
    expect(store.memberReviews).not.toHaveBeenCalled();
    store.publicReviews.mockClear();
    expect(await reviewSection(store, "member-1", "hades")).toEqual({ ...feed, writer: true, own });
    expect(store.memberReviews).toHaveBeenCalledWith("member-1", "hades");
    expect(store.publicReviews).not.toHaveBeenCalled();
  });

  it("dispatches the form POST to Kit and refuses a foreign Origin before the endpoint", async () => {
    const resolve = vi.fn(async () => new Response(null, { status: 303 }));
    const honoFetch = vi.fn(async () => new Response(null, { status: 404 }));
    const dispatch = (method: string, origin = ORIGIN) => {
      const url = new URL("/game-reviews/hades/form", ORIGIN);
      const request = new Request(url, { method, headers: { origin } });
      return dispatchHookRequest(
        { url, request, route: { id: "/game-reviews/[slug]/form" } },
        {
          appUrl: ORIGIN,
          apiFamilies: [{ flag: "true", routes: KIT_GAME_REVIEW_ROUTES }],
          honoFetch,
          resolve,
        },
      );
    };
    expect((await dispatch("POST")).status).toBe(303);
    expect((await dispatch("POST", "https://x.test")).status).toBe(403);
    expect((await dispatch("GET")).status).toBe(404);
    expect(resolve).toHaveBeenCalledOnce();
    expect(honoFetch).toHaveBeenCalledOnce();
  });
});
