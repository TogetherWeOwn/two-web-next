import { expect, it } from "vitest";
import site from "./helpers/site-app";
import { env } from "./helpers/member-data";

it("keeps agent ingestion and redispatch closed", async () => {
  const bindings = {
    ...env,
    AGENT_EVENTS_ENABLED: "false",
    QUEUE_RECONCILE_PREVIEW_ENABLED: "true",
    QUEUE_RECONCILE_OPERATOR_ID: "100000000000000129",
  };
  const init = {
    method: "POST",
    headers: { origin: env.APP_URL, "content-type": "application/json" },
    body: "{}",
  };
  const ingress = await site.request("/api/agent-events", init, bindings);
  const alias = await site.request("/api/agent%2Devents", init, bindings);
  const retry = await site.request("/admin/queue/failed/7/redispatch", init, bindings);
  for (const response of [ingress, alias, retry]) {
    expect(response.status).toBe(404);
    expect(response.headers.get("x-two-renderer")).toBe("kit");
    expect(response.headers.has("set-cookie")).toBe(false);
  }
  expect(await ingress.json()).toMatchObject({ reason: "ingress_disabled" });
  expect(await alias.json()).toMatchObject({ reason: "ingress_disabled" });
  expect(await retry.json()).toEqual({
    error: "redispatch_disabled",
    request_id: retry.headers.get("x-request-id"),
  });
});
