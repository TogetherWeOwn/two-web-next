import assert from "node:assert/strict";
import test from "node:test";
import { fixtureConfig, verifyFixture } from "./release.mjs";

test("rehearsal refuses production targets and bindings", () => {
  const name = "ts-two-web-next-mfproof-mailflare";
  const db = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const productionDb = "afd87e69-c136-4807-9711-5e954eef46fc";
  const target = { name, db, origin: `https://${name}.example.workers.dev` };
  for (const patch of [
    { name: "mailflare" },
    { db: productionDb },
    { origin: "https://webmail.two.gg" },
  ]) {
    assert.throws(() => fixtureConfig({}, { ...target, ...patch }));
  }
  const config = fixtureConfig(
    { send_email: [{ name: "EMAIL" }], services: [{ service: "mailflare" }] },
    target,
  );
  assert.equal(config.send_email, undefined);
  assert.equal(config.services, undefined);
  const bindings = [
    "APP_URL",
    "ASSETS",
    "DB",
    "MAILFLARE_RUM_ENABLED",
    "REALTIME",
    "TURNSTILE_SECRET_KEY",
  ].map((name) => ({
    name,
    ...(name === "DB" && { id: db }),
    ...(name === "MAILFLARE_RUM_ENABLED" && { text: "false" }),
  }));
  verifyFixture({ resources: { bindings } }, db);
  assert.throws(() =>
    verifyFixture({ resources: { bindings: [...bindings, { name: "INBOUND_QUEUE" }] } }, db),
  );
  bindings[2].id = productionDb;
  assert.throws(() => verifyFixture({ resources: { bindings } }, db));
});
