#!/usr/bin/env -S node --import tsx
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import postgres from "postgres";
import { createPostgresSessionStore } from "../../../src/sessions.ts";
import { withA1Identity } from "../../../test/helpers/a1-identity.ts";
import { createMemberDataFixture } from "../../../test/helpers/member-data-db.ts";
import { cookieFor, env, MEMBER, MODERATOR, seed } from "../../../test/helpers/member-data.ts";
import { driveOfflineWorker } from "./offline-worker.mjs";

const [journey, output] = process.argv.slice(2);
const doctor = journey === "--doctor";
assert.ok(
  doctor ? !output : ["offers", "saved", "alert"].includes(journey) && output,
  "Usage: visit-game.mjs --doctor | offers|saved|alert NEW_DIRECTORY",
);
assert.ok(process.env.DATABASE_URL, "Set DATABASE_URL to a disposable test database");

const fixtures = "test/fixtures/two";
const examples = JSON.parse(await readFile(`${fixtures}/examples.json`, "utf8"));
const games = examples.games.map((game, index) => ({ ...game, igdbId: index + 1 }));
const { alert } = examples;
const kestrel = games.find((game) => game.id === alert.gameId);
const recorded = new Map(
  [
    ...(await readFile(`${fixtures}/a2-noon-prices.jsonl`, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    ...JSON.parse(await readFile(`${fixtures}/price-alert-responses.json`, "utf8")),
  ].map(({ path, status, body }) => [path, { status, body }]),
);

/** Game Data API from recordings. The recordings hold no IGDB lookup, batch or history. */
function gameData(url) {
  if (url.origin !== "https://gda.example.test") return undefined;
  const lookup = /^\/v1\/games\/external\/igdb\/(\d+)$/.exec(url.pathname)?.[1];
  const game = games.find(({ igdbId }) => String(igdbId) === lookup);
  if (game)
    return Response.json({
      data: { ...game, external_ids: { igdb: [lookup] }, display: { name: game.name } },
    });
  if (url.pathname === "/v1/prices/steam") {
    const items = url.searchParams
      .get("ids")
      .split(",")
      .map((id) => recorded.get(`/v1/prices/steam/${id}?region=us`)?.body);
    return Response.json({ store: "steam", region: "us", items });
  }
  if (url.pathname.endsWith("/history")) return new Response(null, { status: 404 });
  const answer = recorded.get(`${url.pathname}${url.search}`);
  if (!answer) return undefined;
  const { status, body } = answer;
  return Response.json(body.data?.offers ? withA1Identity(body) : body, { status });
}

const usd = (minor) => `USD\u00a0${(minor / 100).toFixed(2)}`;
const priceText = ({ state, finalMinor }) =>
  ({
    free: "Free now",
    priced: usd(finalMinor),
    missing: "Unavailable",
    expired: "No current price. The last offer has expired.",
  })[state];
const title = (word) => word.charAt(0).toUpperCase() + word.slice(1);
const platform = (name) => ({ pc: "PC", console: "Console" })[name];
const gameOf = (offer) => games.find(({ id }) => id === offer.gameId);
const offerPath = (game, { store, productId, region }) =>
  `/games/${game.slug}?offer=${store}:${productId}&region=${region}`;
const offerCase = (name) => examples.match.find((entry) => entry.case === name);

async function expectOffer(page, game, rows) {
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(game.name);
  await expect(page.getByRole("region", { name: "Selected offer" }).locator("dd")).toHaveText(rows);
  await expect(page.getByRole("region", { name: `Players for ${game.name}` })).toContainText(
    `No open group is listed for ${game.name}.`,
  );
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    "href",
    `${new URL(page.url()).origin}/games/${game.slug}`,
  );
}

const expectCase = (page, entry) =>
  expectOffer(page, gameOf(entry), [
    title(entry.edition),
    platform(entry.platform),
    "Xbox · US",
    priceText(entry.expected),
  ]);

async function offers({ open, capture }) {
  const page = await (await open()).newPage();
  for (const entry of examples.match) {
    await page.goto(offerPath(gameOf(entry), entry));
    await expectCase(page, entry);
    await capture(page, `offer-${entry.case}`);
  }
  const [driftVale] = games;
  await page.goto(offerPath(driftVale, offerCase("E")));
  await expectOffer(page, driftVale, [
    "Not specified",
    "Not specified",
    "Xbox · US",
    `This store offer is not listed for ${driftVale.name}.`,
  ]);
  await capture(page, "namesake-offer");
  await page.goto("/deals");
  await page.getByRole("link", { name: kestrel.name }).first().click();
  await expectOffer(page, kestrel, [
    "Not specified",
    platform(alert.platform),
    "Steam · US",
    usd(alert.thresholdMinor),
  ]);
  await capture(page, "deal-to-game");
}

async function signIn(open, sessions, actor) {
  const context = await open();
  const [name, value] = (await cookieFor(sessions, actor)).split(/=(.*)/s);
  await context.addCookies([
    { name, value, domain: "127.0.0.1", path: "/", secure: true, httpOnly: true },
  ]);
  return context.newPage();
}

const savedGames = (page) => page.getByRole("region", { name: "Your games" });
async function add(page, address) {
  await savedGames(page).getByLabel("Game page address").fill(address);
  await savedGames(page).getByRole("button", { name: "Add game" }).click();
}

async function saved({ open, capture }, sessions) {
  const page = await signIn(open, sessions, MEMBER);
  const list = savedGames(page);
  await page.goto(`/games/${kestrel.slug}`);
  await page.getByRole("link", { name: "Manage wishlist and price alerts" }).click();
  await expect(list).toContainText("Your wishlist is empty.");
  await add(page, `/games/${kestrel.slug}`);
  await expect(list.getByRole("link", { name: kestrel.name })).toBeVisible();
  const deluxe = offerCase("B");
  await add(page, offerPath(gameOf(deluxe), deluxe));
  const edition = list.getByRole("list", { name: "Saved editions" }).getByRole("listitem");
  await expect(edition).toContainText("Drift Vale (Deluxe)");
  await expect(edition).toContainText("PC · Xbox · US");
  await add(page, offerPath(gameOf(deluxe), offerCase("E")));
  await expect(list.getByRole("status")).toContainText("That change could not be saved.");
  await capture(page, "saved");

  const second = await page.context().newPage();
  await second.goto("/profile");
  await savedGames(second).getByRole("link", { name: "Drift Vale (Deluxe)" }).click();
  await expectCase(second, deluxe);
  const other = await signIn(open, sessions, MODERATOR);
  await other.goto("/profile");
  await expect(savedGames(other)).toContainText("Your wishlist is empty.");
  await expect(savedGames(other)).not.toContainText("Drift Vale");

  await list.getByRole("button", { name: /^Remove Drift Vale Deluxe/ }).click();
  await expect(edition).toHaveCount(0);
  await list.getByRole("button", { name: `Remove ${kestrel.name} from Wishlist` }).click();
  await expect(list).toContainText("Your wishlist is empty.");
}

async function priceAlert({ open, capture }, sessions) {
  const page = await signIn(open, sessions, MEMBER);
  await page.goto("/profile");
  await add(page, `/games/${kestrel.slug}`);
  const row = (tab) => savedGames(tab).getByRole("listitem").filter({ hasText: kestrel.name });
  await expect(row(page)).toContainText("No Discord price alert.");
  await page
    .getByLabel(`Discord DM at or below US$ for ${kestrel.name}`)
    .fill(String(alert.thresholdMinor / 100));
  await page.getByRole("button", { name: `Save alert for ${kestrel.name}` }).click();
  const armed = "Discord DM when the US Steam price is $20.00 or less.";
  await expect(row(page)).toContainText(armed);
  await capture(page, "alert-saved");
  const second = await page.context().newPage();
  await second.goto("/profile");
  await expect(row(second)).toContainText(armed);
  await second.getByRole("button", { name: `Turn off alert for ${kestrel.name}` }).click();
  await page.reload();
  await expect(row(page)).toContainText("No Discord price alert.");
  await capture(page, "alert-off");
  await page.getByRole("button", { name: `Remove ${kestrel.name} from Wishlist` }).click();
  await expect(savedGames(page)).toContainText("Your wishlist is empty.");
}

const database = await createMemberDataFixture(process.env.DATABASE_URL);
const url = new URL(process.env.DATABASE_URL);
url.searchParams.set("search_path", database.schemaName);
const client = postgres(url.href, { max: 1 });
try {
  await seed(database.db);
  for (const { igdbId, slug, name } of games)
    await client`insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at, steam_app_id)
      values (${igdbId}, ${slug}, ${name}, true, now(), now() + interval '2 days',
        ${igdbId === kestrel.igdbId ? alert.productId : null})`;
  await client`update store_affiliate_configs set enabled = true where store_key = 'steam'`;
  await client`insert into game_deals (igdb_id, store_key, offer_key, currency, price_minor,
      product_url, is_discounted, observed_at, valid_until)
    values (${kestrel.igdbId}, 'steam', ${alert.productId}, 'USD', ${alert.thresholdMinor},
      ${`https://store.steampowered.com/app/${alert.productId}/`}, true, now(), now() + interval '1 hour')`;
  const sessions = createPostgresSessionStore(client);
  await driveOfflineWorker({
    output,
    bindings: {
      DATABASE_URL: url.href,
      SESSION_SECRET: env.SESSION_SECRET,
      IGDB_GAMES_ENABLED: "true",
      DEALS_HUB_ENABLED: "true",
      STEAM_LINKING_ENABLED: "true",
      ACCOUNT_GAME_LISTS_ENABLED: "true",
      ACCOUNT_PRICE_ALERTS_ENABLED: "true",
      GDA_ENABLED: "true",
      GDA_API_URL: "https://gda.example.test",
      GDA_API_KEY: "synthetic-key",
    },
    posts: ["/account/games"],
    respond: gameData,
    async drive(browser) {
      if (journey === "offers") return offers(browser);
      if (journey === "saved") return saved(browser, sessions);
      if (journey === "alert") return priceAlert(browser, sessions);
      const page = await (await browser.open()).newPage();
      await page.goto(offerPath(games[0], offerCase("B")));
      await expectCase(page, offerCase("B"));
    },
  });
} finally {
  await client.end();
  await database.dispose();
}
