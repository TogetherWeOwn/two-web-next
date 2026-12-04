import assert from "node:assert/strict";

const zone = "togetherweown.com";
const pattern = `${zone}/events`;
const edgeWorker = "two-web-events-cache-production";
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;

async function api(path, method = "GET") {
  const response = await fetch(`https://api.cloudflare.com/client/v4/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(response.ok, `Cloudflare routes API refused ${method} (HTTP ${response.status})`);
  const envelope = await response.json();
  assert.equal(envelope?.success, true, "Cloudflare routes API refused the operation");
  assert.ok((envelope.result_info?.total_pages ?? 1) <= 1, "Incomplete routes API result");
  return envelope.result;
}

if (import.meta.main) {
  const mode = process.argv[2];
  assert.ok(["prepare", "detach"].includes(mode));
  assert.equal(process.env.GITHUB_REF, "refs/heads/main");
  assert.equal(process.env.GITHUB_REF_PROTECTED, "true");
  assert.ok(/^[a-f0-9]{32}$/.test(account ?? "") && token, "Missing production credentials");
  const zones = await api(`zones?name=${zone}&account.id=${account}`);
  assert.ok(Array.isArray(zones) && zones.length === 1, "Cannot identify one production zone");
  const [entry] = zones;
  assert.ok(entry.name === zone && /^[a-f0-9]{32}$/.test(entry.id), "Unexpected production zone");
  const path = `zones/${entry.id}/workers/routes`;
  const route = async () => {
    const records = await api(path);
    assert.ok(Array.isArray(records), "Invalid routes result");
    const matches = records.filter(({ pattern: value }) =>
      [pattern, `https://${pattern}`, `http://${pattern}`].includes(value),
    );
    assert.ok(matches.length <= 1, "More than one exact events route exists");
    if (!matches.length) return undefined;
    const [target] = matches;
    assert.ok(
      target.pattern === pattern &&
        target.script === edgeWorker &&
        /^[a-f0-9]{32}$/.test(target.id),
      "Exact events route targets another configuration",
    );
    return target;
  };
  const current = await route();
  if (mode === "detach" && current) {
    await api(`${path}/${current.id}`, "DELETE");
    assert.equal(await route(), undefined, "Events edge route still exists after detach");
  }
  console.log(`Exact production events route verified (${mode})`);
}
