import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { joinResultCookie } from "../src/return-journey.ts";
import { expectEdgeHit, readEvents } from "./check-events-edge.mjs";
import { session } from "./fixtures/kit-admin-serving.mjs";
import { wrangler } from "./kit-cutover-evidence.mjs";

export async function proveEventsEdge({
  worker,
  origin,
  edgeName,
  configPath,
  tag,
  api,
  owner,
  sessionSecret,
}) {
  const settings = `scripts/${edgeName}/settings`;
  assert.equal(await api(settings), null, "isolated edge Worker already exists");
  const edgeOrigin = new URL(origin);
  edgeOrigin.hostname = edgeOrigin.hostname.replace(`${worker}.`, `${edgeName}.`);
  const config = {
    name: edgeName,
    main: resolve("ci/fixtures/kit-events-edge-site.ts"),
    compatibility_date: "2026-09-29",
    workers_dev: true,
    preview_urls: false,
    services: [{ binding: "ORIGIN", service: worker }],
    version_metadata: { binding: "CF_VERSION_METADATA" },
    vars: {
      APP_URL: edgeOrigin.origin,
      CACHE_ENABLED: "true",
      PROOF_ORIGIN: origin,
    },
  };
  await writeFile(configPath, JSON.stringify(config), { flag: "wx" });
  wrangler("kit", ["deploy", "--config", configPath, "--tag", tag]);

  const before = await expectEdgeHit(edgeOrigin);
  const colo = before.headers["cf-ray"]?.split("-").at(-1);
  assert.match(colo ?? "", /^[A-Z]{3}$/);
  const viewerCookie = await session(owner, "900000000000000391", true, sessionSecret);
  const viewer = await readEvents(edgeOrigin, { cookie: viewerCookie });
  assert.equal(viewer.headers["x-two-events-cache"], undefined);
  assert.ok(viewer.html.includes("Fixture admin serving"), "signed-in request lost its viewer");
  assert.ok(!before.html.includes("Fixture admin serving"), "cache hit contains viewer chrome");

  const flash = (await joinResultCookie("added", sessionSecret)).split(";", 1)[0];
  const journey = await readEvents(edgeOrigin, { cookie: flash });
  assert.equal(journey.headers["x-two-events-cache"], undefined);
  assert.ok(
    journey.headers["set-cookie"]?.some((cookie) => cookie.startsWith("__Host-two_join_result=")),
    "return journey did not issue its cookie deletion",
  );
  const after = await expectEdgeHit(edgeOrigin);
  assert.ok(after.html === before.html, "signed-in or cookie-setting request modified cached HTML");

  await delay(61_000);
  const expired = await readEvents(edgeOrigin);
  assert.equal(
    expired.headers["cf-ray"]?.split("-").at(-1),
    colo,
    "edge expiry probe changed colo",
  );
  assert.equal(expired.headers["x-two-events-cache"], "MISS", "expired HTML was not refreshed");
  console.info("Isolated /events proved edge hit, signed-in and Set-Cookie bypass, and expiry");
}
