import assert from "node:assert/strict";
import { tsImport } from "tsx/esm/api";
import { session, visit } from "./kit-admin-serving.mjs";

export async function verifyCommunityRanking({ origin, owner, secrets }) {
  const worker = { name: "isolated Community ranking", origin };
  const memberId = "910000000000000001";
  await owner.begin(async (sql) => {
    await sql`INSERT INTO users (id, username, member)
      SELECT (${memberId}::bigint + n)::text, 'Community ranking fixture', true
      FROM generate_series(0, 9) AS n`;
    await sql`INSERT INTO member_game_lists (member_id, igdb_id, list)
      SELECT (${memberId}::bigint + n)::text, igdb_id, 'wishlist'
      FROM games CROSS JOIN generate_series(0, 9) AS n WHERE slug = 'cyberpunk-2077'`;
  });
  const cookie = await session(owner, memberId, false, secrets.SESSION_SECRET);
  const headers = { cookie };
  const profile = await visit(worker, "/profile", 200, { headers });
  assert.ok(profile.text.includes('id="community-counts"'), "profile lacks Community controls");
  await visit(worker, "/profile", 200, { method: "HEAD", headers });

  const { refreshCommunityRanks } = await tsImport(
    "../../src/games/community-ranks.ts",
    import.meta.url,
  );
  const rankPage = async (ranked) => {
    await refreshCommunityRanks(owner);
    const { text } = await visit(worker, "/games?sort=most-wanted", 200);
    assert.ok(text.includes("Most wanted (Community)"), "Community sort is missing");
    assert.equal(text.includes("Community Top 100"), ranked, "unexpected published Community tier");
  };
  await rankPage(true);

  const { headers: changed } = await visit(worker, "/auth/steam/consent", 303, {
    method: "POST",
    headers,
    body: new URLSearchParams({ preference: "community-snapshots", opt_out: "1" }),
  });
  const location = new URL(changed.get("location"), origin);
  assert.ok(location.origin === origin && location.pathname === "/profile");
  const { text } = await visit(worker, location.pathname + location.search, 200, { headers });
  assert.ok(text.includes("will be excluded from future Community counts and ranks"));
  const [pref] = await owner`SELECT community_game_snapshots_opt_out AS opted_out
    FROM profiles WHERE user_id = ${memberId}`;
  assert.equal(pref?.opted_out, true, "Community preference was not saved");

  // Rehearse the next hourly refresh without waiting on the production cadence.
  await owner`UPDATE game_member_stats SET observed_at = now() - interval '1 hour'
    WHERE scope = 'community'`;
  await rankPage(false);
  console.info(
    "Isolated Community sort and profile GET/HEAD passed; opt-out removed the ranking tier",
  );
}
