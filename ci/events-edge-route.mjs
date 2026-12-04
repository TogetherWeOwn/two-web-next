import assert from "node:assert/strict";

const name = "togetherweown.com";
const pattern = `${name}/events`;
const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env;
const id = /^[a-f0-9]{32}$/;

async function api(path, method = "GET") {
  const response = await fetch(`https://api.cloudflare.com/client/v4/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(response.ok, `Cloudflare routes API refused ${method} (HTTP ${response.status})`);
  const { success, result, result_info: info } = await response.json();
  assert.ok(success === true && (info?.total_pages ?? 1) <= 1, "Invalid routes API result");
  return result;
}

assert.ok(
  process.env.GITHUB_REF === "refs/heads/main" && process.env.GITHUB_REF_PROTECTED === "true",
);
assert.ok(id.test(account ?? "") && token, "Missing production credentials");
const zones = await api(`zones?name=${name}&account.id=${account}`);
assert.ok(zones.length === 1 && zones[0].name === name && id.test(zones[0].id));
const path = `zones/${zones[0].id}/workers/routes`;
const exact = async () => (await api(path)).filter((route) => route.pattern === pattern);
const routes = await exact();
if (routes.length) {
  const [route] = routes;
  assert.ok(
    routes.length === 1 && route.script === "two-web-events-cache-production" && id.test(route.id),
    "Unexpected worker on exact events route",
  );
  await api(`${path}/${route.id}`, "DELETE");
  assert.ok(!(await exact()).length, "The events edge route is still attached");
}
