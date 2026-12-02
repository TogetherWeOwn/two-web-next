import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { renewedModerator, session, visit } from "./kit-admin-serving.mjs";

const callback = "/auth/discord/callback";
const stateCookie = "__Host-two_oauth_state";

export function stagedAuthJourney({ origin, owner, secrets, authOnRollback = false }) {
  const worker = { name: "isolated Auth cutover", origin };
  const moderatorId = String(900000000000000000n + BigInt(`0x${randomBytes(7).toString("hex")}`));
  let cookie;
  let pending;

  async function status(headers, authenticated, owned) {
    const result = await visit(worker, "/auth/status", 200, { headers, owned });
    assert.equal(result.headers.get("vary"), "Cookie");
    assert.equal(result.headers.getSetCookie().length, 0);
    assert.deepEqual(JSON.parse(result.text), { authenticated });
  }

  return async (step) => {
    const owned = authOnRollback || step === "kit";
    cookie ??= await session(owner, moderatorId, true, secrets.SESSION_SECRET);
    await status({ cookie }, true, owned);
    await status({ authorization: `Bearer ${secrets.OPS_CONTROL_TOKEN}` }, false, owned);
    const admin = await visit(worker, "/admin", 200, { headers: { cookie, accept: "text/html" } });
    cookie = renewedModerator(admin.headers);

    if (pending) {
      // A valid denial consumes the real stored journey without contacting Discord.
      const { path, headers } = pending;
      const denied = await visit(worker, path, 302, { headers, owned });
      assert.equal(denied.headers.get("location"), "/?n=signin_denied");
      assert.ok(
        denied.headers
          .getSetCookie()
          .some(
            (line) =>
              line.startsWith(`${stateCookie}=`) && /(?:^|;\s*)max-age=0(?:;|$)/i.test(line),
          ),
        "the next Worker version consumed the OAuth journey",
      );
      const replay = await visit(worker, path, 302, { headers, owned });
      assert.equal(replay.headers.get("location"), "/?n=signin_denied");
      assert.equal(replay.headers.getSetCookie().length, 0, "replay did not consume again");
    }

    if (step === "undo") {
      await visit(worker, "/logout", 303, {
        method: "POST",
        headers: { cookie },
        body: new URLSearchParams(),
        owned,
        noStore: false,
      });
      await status({ cookie }, false, owned);
      await visit(worker, "/admin", 302, { headers: { cookie } });
      return;
    }

    const login = await visit(worker, "/auth/discord", 302, { owned });
    const authorize = new URL(login.headers.get("location"));
    assert.equal(authorize.origin + authorize.pathname, "https://discord.com/oauth2/authorize");
    assert.equal(authorize.searchParams.get("redirect_uri"), origin + callback);
    const state = authorize.searchParams.get("state");
    assert.ok(state && /^[0-9a-f-]{36}$/.test(state), "the sign-in issued a state");
    const line = login.headers.getSetCookie().find((value) => value.startsWith(`${stateCookie}=`));
    assert.ok(
      line?.endsWith("; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax"),
      "OAuth state cookie attributes",
    );
    pending = {
      path: `${callback}?${new URLSearchParams({ state, error: "access_denied" })}`,
      headers: { cookie: line.split(";", 1)[0] },
    };
  };
}
