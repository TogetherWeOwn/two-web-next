import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import postgres from "postgres";
import {
  parseRenderedPage,
  renderedAttribute,
  renderedElements,
  renderedText,
} from "../rendered-page.mjs";

const gameId = 2_000_000_001;
const slug = "fixture-offer-recovery";
const product = "https://www.humblebundle.com/store/fixture-offer-recovery";
const tracking = "https://humblebundle.sjv.io/c/10/20/30?prodsku=fixture-offer";
const steam = "https://store.steampowered.com/app/1091500/";
const heading = "This offer is no longer available";
const activated = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-User": "?1" };

export async function assertOfferRecovery({ origin, databaseUrl }) {
  const sql = postgres(databaseUrl, { max: 1 });
  const request = (path, method = "GET") =>
    fetch(origin + path, {
      method,
      redirect: "manual",
      headers: activated,
      signal: AbortSignal.timeout(10_000),
    });
  try {
    const [{ enabled }] =
      await sql`select enabled from store_affiliate_configs where store_key = 'humble-bundle'`;
    await sql`insert into games (igdb_id, slug, name, allowlisted, fetched_at, stale_at)
      values (${gameId}, ${slug}, 'Offer recovery fixture', true, now(), now() + interval '2 days')`;
    try {
      await sql`update store_affiliate_configs set enabled = true where store_key = 'humble-bundle'`;
      const offers = await sql`
        insert into game_deals (igdb_id, store_key, offer_key, currency, price_minor, product_url,
          affiliate_url, is_discounted, observed_at, valid_until)
        values
          (${gameId}, 'humble-bundle', 'fixture-active', 'USD', 1234, ${product}, ${tracking},
            true, now(), now() + interval '30 minutes'),
          (${gameId}, 'humble-bundle', 'fixture-expired', 'USD', 1234, ${product}, ${tracking},
            true, now() - interval '1 day', now() - interval '1 hour'),
          (${gameId}, 'steam', 'fixture-direct', 'USD', 1234, ${steam}, null,
            true, now(), now() + interval '30 minutes')
        returning id, offer_key`;
      const [active, expired, direct] = ["fixture-active", "fixture-expired", "fixture-direct"].map(
        (key) => offers.find(({ offer_key }) => offer_key === key).id,
      );
      for (const [source, path] of [
        ["hub", "/deals"],
        ["game", "/games/" + slug],
      ]) {
        const out = `/deals?out=${active}&source=${source}`;
        const page = await request(path);
        assert.equal(page.status, 200);
        const document = parseRenderedPage(await page.text());
        const links = Array.from(renderedElements(document, { tag: "a" }), (link) =>
          renderedAttribute(link, "href"),
        );
        assert.ok(
          links.some((href) => href === out),
          source,
        );
        assert.ok(
          links.some((href) => href === steam),
          source,
        );
        const response = await request(out, source === "hub" ? "GET" : "HEAD");
        assert.equal(response.status, 302);
        assert.equal(
          response.headers.get("location"),
          `${tracking}&u=${encodeURIComponent(product)}`,
        );
        assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
        await response.body?.cancel();
      }

      const expiredPath = `/deals?out=${expired}&source=hub`;
      const pausedPath = `/deals?out=${active}&source=game`;
      async function assertUnavailable(path) {
        for (const method of ["GET", "HEAD"]) {
          const response = await request(path, method);
          assert.equal(response.status, 404, path);
          assert.equal(response.headers.get("cache-control"), "no-store");
          assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
          assert.equal(response.headers.get("location"), null);
          const body = await response.text();
          if (method === "HEAD") assert.equal(body, "");
          else {
            const document = parseRenderedPage(body);
            const [main] = renderedElements(document, { tag: "main" });
            assert.ok(main);
            const links = Array.from(renderedElements(main, { tag: "a" }), (link) => [
              renderedAttribute(link, "href"),
              renderedText(link),
            ]);
            assert.deepEqual(links, [["/deals", "Browse current deals"]]);
            assert.ok(body.includes(heading));
            assert.ok(body.includes('<meta name="robots" content="noindex, nofollow"'));
            assert.doesNotMatch(body, /prodsku=fixture-offer|\/store\/fixture-offer-recovery/);
            const reference = response.headers.get("x-request-id");
            assert.ok(reference);
            assert.ok(body.includes(reference));
          }
        }
      }
      await assertUnavailable(expiredPath);
      await sql`update store_affiliate_configs set enabled = false where store_key = 'humble-bundle'`;
      await assertUnavailable(pausedPath);
      const steamOut = await request(`/deals?out=${direct}&source=hub`, "HEAD");
      assert.equal(
        steamOut.status,
        404,
        "direct Steam deal cannot be used as a sponsored redirect",
      );
      await captureRecovery(origin, expiredPath, pausedPath);
      console.log("PASS Kit Worker offer recovery, sponsored 302 and direct Steam links");
    } finally {
      await sql.begin(async (tx) => {
        await tx`delete from game_deals where igdb_id = ${gameId}`;
        await tx`delete from games where igdb_id = ${gameId}`;
        await tx`update store_affiliate_configs set enabled = ${enabled} where store_key = 'humble-bundle'`;
      });
    }
  } finally {
    await sql.end();
  }
}

async function captureRecovery(origin, expiredPath, pausedPath) {
  const output = process.env.KIT_OFFER_RECOVERY_EVIDENCE_DIR;
  if (!output) return;
  await mkdir(output, { recursive: true });
  const browser = await chromium.launch();
  try {
    for (const viewport of [
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]) {
      const page = await browser.newPage({ viewport, javaScriptEnabled: false });
      await page.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      for (const [state, path] of [
        ["generic-404", "/deals?out=invalid&source=hub"],
        ["expired-offer", expiredPath],
        ["paused-store", pausedPath],
      ]) {
        assert.equal((await page.goto(origin + path)).status(), 404);
        const title = state === "generic-404" ? "We cannot find that page" : heading;
        await page.getByRole("heading", { name: title, exact: true }).waitFor();
        await page.screenshot({ path: join(output, `${state}-${viewport.width}.png`) });
      }
      const recovered = page.getByRole("link", { name: "Browse current deals", exact: true });
      await recovered.click();
      assert.equal(page.url(), origin + "/deals");
      assert.equal(await page.getByRole("main").locator(`a[href="${steam}"]`).count(), 1);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
