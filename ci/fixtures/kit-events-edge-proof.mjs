import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { signedCookieHeader } from "../../src/http/signed-cookie.ts";
import { expectEdgeHit, readEvents } from "./kit-events-edge-http.mjs";
import { session } from "./kit-admin-serving.mjs";
import { wrangler } from "../kit-cutover-evidence.mjs";

export async function proveEventsEdge({ proof, origin, configPath, api, owner, sessionSecret }) {
  const { identity, worker } = proof;
  const tag = `${identity.sourceSha}-${identity.runId}-${identity.runAttempt}`;
  const edgeName = `ts-two-web-next-edge${identity.runId}-a${identity.runAttempt}`;
  const settings = `scripts/${edgeName}/settings`;
  assert.equal(await api(settings), null, "isolated edge Worker already exists");
  const edgeOrigin = new URL(origin);
  edgeOrigin.hostname = edgeOrigin.hostname.replace(`${worker}.`, `${edgeName}.`);
  const config = {
    name: edgeName,
    main: resolve("ci/fixtures/kit-events-edge-site.ts"),
    compatibility_date: "2026-09-29",
    compatibility_flags: ["nodejs_compat"],
    workers_dev: true,
    preview_urls: false,
    services: [{ binding: "ORIGIN", service: worker }],
    version_metadata: { binding: "CF_VERSION_METADATA" },
    vars: {
      APP_URL: edgeOrigin.origin,
      PROOF_ORIGIN: origin,
    },
  };
  await writeFile(configPath, JSON.stringify(config), { flag: "wx" });
  try {
    wrangler("kit", ["deploy", "--config", configPath, "--tag", tag]);
    await verifyEdgeServing(edgeOrigin, owner, sessionSecret);
  } finally {
    if ((await api(settings)) !== null) await api(`scripts/${edgeName}`, "DELETE");
    assert.equal(await api(settings), null, "isolated edge Worker cleanup failed");
  }
}

async function verifyEdgeServing(edgeOrigin, owner, sessionSecret) {
  const before = await expectEdgeHit(edgeOrigin);
  const colo = before.headers["cf-ray"]?.split("-").at(-1);
  assert.match(colo ?? "", /^[A-Z]{3}$/);
  const viewerCookie = await session(owner, "900000000000000391", true, sessionSecret);
  const viewer = await readEvents(edgeOrigin, { cookie: viewerCookie });
  assert.equal(viewer.headers["x-two-events-cache"], undefined);
  assert.ok(viewer.html.includes("Fixture admin serving"), "signed-in request lost its viewer");
  assert.ok(!before.html.includes("Fixture admin serving"), "cache hit contains viewer chrome");

  const flash = (await signedCookieHeader("__Host-two_join_result", "added", sessionSecret)).split(
    ";",
    1,
  )[0];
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
