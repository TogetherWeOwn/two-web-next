import assert from "node:assert/strict";

const gamePath = "/games/cyberpunk-2077";

export async function verifyCatalogServing(
  origin,
  { enabled = true, fixture = false, fetchImpl = fetch } = {},
) {
  const fetchPage = async (path, status) => {
    const response = await fetchImpl(new URL(path, origin), {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { "cache-control": "no-cache" },
    });
    assert.equal(response.status, status, `unexpected catalog status for ${path}`);
    return response.text();
  };
  const [deals, game, sitemap] = await Promise.all([
    fetchPage("/deals", enabled ? 200 : 404),
    fetchPage(gamePath, enabled ? 200 : 404),
    fetchPage("/sitemap_index.xml", 200),
    fetchPage("/games/no-such-cutover-fixture", 404),
  ]);
  for (const path of ["/deals", gamePath]) {
    assert.equal(
      sitemap.includes(`<loc>${new URL(path, origin)}</loc>`),
      enabled,
      `unexpected sitemap entry for ${path}`,
    );
  }
  if (!enabled) return;
  const name = fixture ? /Catalog cutover fixture/ : /Cyberpunk 2077/;
  const checkedSteamOffer = (page) =>
    page.includes("store.steampowered.com/app/") && page.includes("Price checked");
  assert.match(game, name, "sample game name is missing");
  assert.match(game, /www\.igdb\.com/, "sample game lacks IGDB attribution");
  assert.ok(
    checkedSteamOffer(deals) || checkedSteamOffer(game),
    "no current Steam offer on the hub or sample game",
  );
  if (fixture) assert.match(deals, name, "fixture offer is missing from the hub");
}
