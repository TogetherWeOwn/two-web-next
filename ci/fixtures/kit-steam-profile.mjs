import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const steamId = "76561197960265729";
const ns = "http://specs.openid.net/auth/2.0";
export const fixtureSteamVars = {
  STEAM_LINKING_ENABLED: "true",
  STEAM_WEB_API_KEY: "fixture-steam-transport",
};

export async function prepareKitSteamFixture(worker, entry) {
  await writeFile(
    entry,
    `
import worker from ${JSON.stringify(worker)};
globalThis.fetch = async (input, options) => {
  const request = new Request(input, options);
  const url = new URL(request.url);
  if (url.href === "https://steamcommunity.com/openid/login" && request.method === "POST") {
    const fields = new URLSearchParams(await request.text());
    if (fields.get("openid.mode") === "check_authentication" &&
        fields.get("openid.sig") === "fixture-signature") {
      return new Response("ns:${ns}\\nis_valid:true\\n");
    }
  }
  if (url.origin === "https://api.steampowered.com" &&
      url.pathname === "/IPlayerService/GetOwnedGames/v0001/" &&
      url.searchParams.get("steamid") === "${steamId}" && !url.searchParams.has("key") &&
      request.headers.get("x-webapi-key") === "${fixtureSteamVars.STEAM_WEB_API_KEY}") {
    return Response.json({ response: { game_count: 1, games: [{ appid: 440, playtime_forever: 42 }] } });
  }
  throw new Error("Unexpected outbound request in the Steam fixture");
};
export default worker;
`,
  );
  return entry;
}

export async function assertSteamProfile({ steam, off, newCookie, sql, owner }) {
  const output = process.env.KIT_PROFILE_WRITE_EVIDENCE_DIR;
  const gamesForOwner = () => sql`select 1 from member_steam_games where member_id = ${owner}`;
  const linksForOwner = () => sql`select 1 from member_steam_links where member_id = ${owner}`;
  if (output) await mkdir(output, { recursive: true });
  const browser = await chromium.launch();
  try {
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      const context = await browser.newContext({ viewport, javaScriptEnabled: false });
      try {
        await context.route("**/*", (route) =>
          [steam, off].includes(new URL(route.request().url()).origin)
            ? route.continue()
            : route.abort(),
        );
        const [name, value] = (await newCookie()).split(/=(.*)/s);
        await context.addCookies([
          {
            name,
            value,
            domain: new URL(steam).hostname,
            path: "/",
            secure: true,
            httpOnly: true,
            sameSite: "Lax",
          },
        ]);
        const page = await context.newPage();
        const panel = page.getByRole("region", { name: "Steam", exact: true });
        const notice = panel.getByRole("status");
        const capture = async (state, locator) => {
          if (!output) return;
          await locator?.scrollIntoViewIfNeeded();
          await page.screenshot({
            path: join(output, `steam-${state}-${viewport.width}.png`),
            animations: "disabled",
          });
        };

        assert.equal((await page.goto(off + "/profile")).status(), 200);
        assert.equal(await panel.count(), 0);
        await capture("off", page.getByRole("heading", { name: "Edit your profile" }));
        for (const [verb, endpoint] of [
          ["GET", "login"],
          ["GET", "callback"],
          ["POST", "unlink"],
          ["POST", "consent"],
          ["POST", "sync"],
        ]) {
          const disabled = await context.request.fetch(off + "/auth/steam/" + endpoint, {
            method: verb,
            headers: { origin: off },
          });
          assert.equal(disabled.status(), 404);
          await disabled.dispose();
        }
        const profile = await page.goto(steam + "/profile");
        assert.equal(profile.status(), 200);
        assert.equal(profile.headers()["x-two-renderer"], "kit");
        await panel.waitFor();
        await capture("unlinked", panel);

        // Members without a Steam link still count through wishlists, so they can opt out.
        const counts = page.getByRole("region", { name: "Community counts", exact: true });
        const optOut = counts.getByRole("checkbox", {
          name: "Exclude my games from Community counts",
        });
        const saveCounts = counts.getByRole("button", { name: "Save Community preference" });
        const savedOptOut = async () =>
          (
            await sql`select community_game_snapshots_opt_out as v from profiles
            where user_id = ${owner}`
          )[0]?.v ?? false;
        assert.equal(await optOut.isChecked(), false);
        await optOut.check();
        await saveCounts.click();
        assert.equal(new URL(page.url()).hash, "#community-counts");
        assert.equal(await optOut.isChecked(), true);
        assert.equal(await savedOptOut(), true);
        assert.match(await counts.getByRole("status").textContent(), /wishlists and Steam games/);
        assert.equal(await notice.count(), 0);
        await capture("community-opted-out", counts);
        await optOut.uncheck();
        await saveCounts.click();
        assert.equal(new URL(page.url()).hash, "#community-counts");
        assert.equal(await optOut.isChecked(), false);
        assert.equal(await savedOptOut(), false);
        assert.match(await counts.getByRole("status").textContent(), /can be included/);
        assert.equal(await notice.count(), 0);
        await capture("community-included", counts);
        await page.goto(steam + "/profile");

        const returnTo = async () => {
          const link = await panel
            .getByRole("link", { name: "Link Steam account" })
            .getAttribute("href");
          assert.equal(link, "/auth/steam/login");
          const login = await context.request.get(steam + link, {
            maxRedirects: 0,
            headers: { "sec-fetch-site": "same-origin" },
          });
          assert.equal(login.status(), 303);
          const provider = new URL(login.headers().location);
          assert.equal(provider.origin, "https://steamcommunity.com");
          await login.dispose();
          return new URL(provider.searchParams.get("openid.return_to"));
        };

        const cancel = await returnTo();
        cancel.searchParams.set("openid.mode", "cancel");
        await page.goto(cancel.href);
        assert.match(await notice.textContent(), /cancelled/);
        await capture("cancelled", panel);

        const assertion = await returnTo();
        const identity = "https://steamcommunity.com/openid/id/" + steamId;
        for (const [key, value] of Object.entries({
          ns,
          mode: "id_res",
          identity,
          claimed_id: identity,
          op_endpoint: "https://steamcommunity.com/openid/login",
          return_to: assertion.href,
          response_nonce: new Date().toISOString().replace(/\.\d+Z$/, "Z") + "fixture",
          assoc_handle: "fixture-association",
          sig: "fixture-signature",
          signed: "op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle",
        }))
          assertion.searchParams.set("openid." + key, value);
        await page.goto(assertion.href);
        const consent = panel.getByRole("checkbox", {
          name: "Allow Steam library and playtime sync",
        });
        assert.equal(await consent.isChecked(), false);
        assert.equal(await panel.getByText("Steam account linked.", { exact: true }).count(), 1);
        assert.ok(!(await page.content()).includes(steamId));
        assert.equal((await gamesForOwner()).length, 0);
        await capture("linked", panel);

        const save = panel.getByRole("button", { name: "Save sync preference" });
        await consent.check();
        await save.click();
        assert.equal(await consent.isChecked(), true);
        await capture("opted-in", panel);
        await panel.getByRole("button", { name: "Sync now" }).click();
        assert.match(await notice.textContent(), /library and playtime synced/);
        const imported = await sql`
          select app_id::int, playtime_minutes from member_steam_games where member_id = ${owner}`;
        assert.deepEqual(Array.from(imported), [{ app_id: 440, playtime_minutes: 42 }]);
        await capture("synced", panel);

        await consent.uncheck();
        await save.click();
        assert.match(await notice.textContent(), /sync is off/);
        assert.equal((await gamesForOwner()).length, 0);
        await capture("opted-out", panel);
        await consent.check();
        await save.click();
        const limited = await context.request.post(steam + "/auth/steam/sync", {
          headers: { origin: steam },
        });
        assert.equal(limited.status(), 429, "changing consent keeps the per-member sync limit");
        await limited.dispose();
        // The profile form's sync uses the branded refusal, not the programmatic one.
        // A fresh member hit keeps the limit spent however long the steps above took.
        await sql`insert into web_throttle_hits (bucket) values (${`steam-sync-member:${owner}`})`;
        const branded = await context.request.post(steam + "/auth/steam/sync?from=profile", {
          headers: { origin: steam, accept: "application/json" },
        });
        assert.equal(branded.status(), 429, "the profile sync keeps the per-member sync limit");
        const refusal = branded.headers();
        assert.equal(refusal["content-type"], "application/json");
        assert.equal(refusal["cache-control"], "no-store, private");
        assert.equal(refusal.vary, "Accept");
        assert.match(refusal["retry-after"], /^[1-9]\d*$/);
        const envelope = await branded.json();
        assert.equal(envelope.code, "rate_limited");
        assert.equal(envelope.retry_after, Number(refusal["retry-after"]));
        // The Kit hook adds the per-request reference; the endpoint adds no other ID.
        assert.match(refusal["x-request-id"] ?? "", /\S/);
        assert.equal(envelope.request_id, refusal["x-request-id"]);
        assert.deepEqual(Object.keys(envelope).sort(), [
          "code",
          "message",
          "next",
          "reason",
          "request_id",
          "retry_after",
        ]);
        await branded.dispose();
        await panel.getByRole("button", { name: "Unlink Steam" }).click();
        assert.match(await notice.textContent(), /unlinked/);
        assert.equal((await linksForOwner()).length, 0);
        await capture("unlinked-result", panel);
        await sql`insert into member_steam_links (member_id, steam_id64) values (${owner}, ${steamId})`;
        await sql`update web_sessions set member = false where user_id = ${owner}`;
        const formerMember = await context.request.post(steam + "/auth/steam/unlink", {
          headers: { origin: steam },
          maxRedirects: 0,
        });
        assert.equal(formerMember.status(), 303, "a signed-in former member can unlink");
        await formerMember.dispose();
        assert.equal((await linksForOwner()).length, 0);
      } finally {
        await context.close();
        await sql`delete from web_throttle_hits where bucket = ${`steam-sync-member:${owner}`}`;
      }
    }
    console.log("PASS Steam link, consent, import, opt-out, unlink and flag-off browser states");
  } finally {
    await browser.close();
  }
}
