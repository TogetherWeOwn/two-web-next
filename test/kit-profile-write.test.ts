import { afterEach, describe, expect, it, vi } from "vitest";
import { PROFILE_COPY, PROFILE_MIN_FILL_MS } from "../src/islands/contracts-member-profile";
import {
  baseline,
  fixture,
  httpCases,
  OWNER,
  REQUEST_ID,
  response,
} from "./fixtures/kit-profile-write";

const saved = { saved: true, message: PROFILE_COPY.saved };

describe("Kit profile write HTTP adapter", () => {
  afterEach(() => vi.restoreAllMocks());

  it("accepts the editor payload at the timing boundary and swallows a fast valid draft", async ({
    onTestFinished,
  }) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    onTestFinished(() => {
      clock.mockRestore();
    });
    const { write, save, find, throttle, rotate, sessionGet } = await fixture();
    const editor = {
      bio: "  Synthetic editor draft  ",
      games_text: "Chess\r\n Go \nChess",
      timezone: "Europe/London",
      leaderboard_opt_out: true,
      website: "",
      formOpenedAt: now - PROFILE_MIN_FILL_MS,
    };
    for (const body of [
      editor,
      { ...editor, formOpenedAt: editor.formOpenedAt + 1 },
      { ...editor, website: "filled" },
    ]) {
      const res = response(await write(JSON.stringify(body)));
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("vary")).toBeNull();
      expect(await res.json()).toEqual(saved);
    }
    expect(sessionGet).toHaveBeenCalledBefore(throttle);
    expect(throttle).toHaveBeenCalledBefore(find);
    expect(throttle).toHaveBeenNthCalledWith(1, `profile-write:${OWNER}`);
    expect(rotate).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledExactlyOnceWith(OWNER, {
      bio: "Synthetic editor draft",
      games: ["Chess", "Go"],
      timezone: "Europe/London",
      leaderboardOptOut: true,
    });
    const olderClient = response(await write(JSON.stringify({ games: [] })));
    expect(olderClient.status).toBe(200);
    expect(save.mock.lastCall?.[1]).not.toHaveProperty("leaderboardOptOut");
  });

  it.each([
    ["guest", 401, "Cookie"],
    ["non-member", 403, "Accept"],
    ["moderator", 403, "Accept"],
  ] as const)("refuses %s without reading or changing the target", async (role, status, vary) => {
    const { write, id, find, save, throttle } = await fixture(role);
    const res = response(await write("{"));
    expect(res.status).toBe(status);
    expect(res.headers.get("vary")).toBe(vary);
    expect(await res.text()).not.toContain(baseline.bio);
    expect(find).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(throttle.mock.calls).toEqual(role === "moderator" ? [[`profile-write:${id}`]] : []);
  });

  it("keeps feed-shaped refusals after decoding the route path", async () => {
    const path = "/members/synthetic%2Emd";
    const outsider = await fixture("non-member");
    const denied = response(await outsider.write("{}", "PATCH", {}, path));
    expect(denied.status).toBe(403);
    expect(await denied.text()).toBe("Forbidden");

    const owner = await fixture();
    owner.throttle.mockResolvedValueOnce({ limited: true, retryAfter: 9 });
    const limited = response(await owner.write("{}", "PATCH", {}, path));
    expect(limited.status).toBe(429);
    expect(await limited.text()).toBe("Too many requests");

    const broken = new ReadableStream<Uint8Array>({
      start: (controller) => controller.error(new Error("synthetic upload failure")),
    });
    const malformed = response(await owner.write(broken, "PATCH", {}, path));
    expect(malformed.status).toBe(400);
    expect(await malformed.text()).toBe("Bad request");
    expect(owner.find).not.toHaveBeenCalled();
  });

  it("retains the recovery cookie and safe destination for native writes", async () => {
    const { env, write, sessionGet } = await fixture("guest");
    const result = response(
      await write(new URLSearchParams({ _method: "PATCH" }), "POST", {
        accept: "text/html",
        referer: `${env.APP_URL}/profile?settings=1`,
      }),
    );
    expect(result.status).toBe(303);
    expect(result.headers.get("location")).toBe("/auth/recover?next=%2Fprofile%3Fsettings%3D1");
    expect(result.headers.get("set-cookie")).toMatch(
      /^__Host-two_expired_write=pending%7C%2Fprofile%3Fsettings%3D1\..+; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
    );
    expect(await result.text()).toBe("");
    expect(sessionGet).not.toHaveBeenCalled();
  });

  it("keeps repeated multipart fields in wire order for a native POST", async () => {
    const { write, save } = await fixture();
    const form = new FormData();
    form.append("_method", "PATCH");
    form.append("games", "Go");
    form.append("games", "Chess");
    form.append("leaderboard_opt_out", "0");
    form.append("leaderboard_opt_out", "1");
    const result = response(await write(form, "POST", { accept: "text/html" }));
    expect(result.status).toBe(303);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      OWNER,
      expect.objectContaining({ games: ["Go", "Chess"], leaderboardOptOut: true }),
    );
  });

  it("keeps malformed request contents out of diagnostics", async ({ onTestFinished }) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      warn.mockRestore();
    });
    const { write, save } = await fixture();
    const res = response(await write('{"bio":"PRIVATE_SYNTHETIC_TEXT"'));
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("PRIVATE_SYNTHETIC_TEXT");
    expect(warn).toHaveBeenCalledWith("profile.write.malformed_body", {
      exception: "SyntaxError",
      content_type: "application/json",
      request_id: REQUEST_ID,
    });
    expect(save).not.toHaveBeenCalled();
  });

  it.each(httpCases)("$name", async (sample) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await fixture("owner", sample.options);
    sample.setup?.(f);
    const result = await f.write(...(sample.request ?? ['{"games":[]}']));
    if (sample.draft) {
      expect(result).toMatchObject({
        status: sample.status,
        member: baseline,
        values: { bio: "Synthetic draft" },
        ...sample.draft,
      });
      expect(f.store.rows.get(OWNER)).toEqual(baseline);
    } else {
      const res = response(result);
      expect(res.status).toBe(sample.status);
      expect(res.headers.get("vary")).toBe(sample.vary ?? null);
      expect(res.headers.get("allow")).toBe(sample.allow ?? null);
      expect(res.headers.get("retry-after")).toBe(sample.retry ?? null);
      if (sample.contentType)
        expect(res.headers.get("content-type")?.split(";")[0]).toBe(sample.contentType);
      if (res.status === 303) expect(res.headers.get("location")).toBe(`/members/${OWNER}`);
      if (sample.body) expect(await res.text()).toContain(sample.body);
    }
    expect(f.save).toHaveBeenCalledTimes(sample.save ? 1 : 0);
    if (sample.log)
      expect(error).toHaveBeenCalledWith(sample.log, {
        exception: "Error",
        request_id: REQUEST_ID,
      });
    if (sample.beforeSession) {
      expect(f.sessionGet).not.toHaveBeenCalled();
      expect(f.throttle).not.toHaveBeenCalled();
    }
  });
});
