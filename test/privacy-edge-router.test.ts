import { expect, it, vi } from "vitest";
import { renderPrivacyAtEdge } from "../src/privacy-edge-render";
import router from "../src/privacy-edge-router";
import { dispatchHookRequest } from "../src/route-ownership";

const origin = "https://togetherweown.com";
const url = `${origin}/privacy`;

function bindings(privacyFetch: (request: Request) => Promise<Response>) {
  const originFetch = vi.fn(async () => new Response("ordinary privacy"));
  const edgeFetch = vi.fn(privacyFetch);
  const env = {
    APP_URL: origin,
    ORIGIN: { fetch: originFetch } as unknown as Fetcher,
    PRIVACY: { fetch: edgeFetch } as unknown as Fetcher,
  };
  return { env, originFetch, edgeFetch };
}

it("routes clean anonymous navigation to Kit and forwards bypasses unchanged", async () => {
  const kit = new Response("Kit privacy", {
    headers: { "x-two-renderer": "kit", "x-sveltekit-page": "true" },
  });
  const { env, edgeFetch, originFetch } = bindings(async () => kit);

  const clean = new Request(url, { headers: { "sec-fetch-mode": "navigate" } });
  expect(await router.fetch(clean, env)).toBe(kit);
  expect(edgeFetch).toHaveBeenCalledExactlyOnceWith(clean);
  expect(originFetch).not.toHaveBeenCalled();

  const bypass = new Request(url, { headers: { cookie: "fixture=1" } });
  expect(await (await router.fetch(bypass, env)).text()).toBe("ordinary privacy");
  expect(originFetch).toHaveBeenCalledExactlyOnceWith(bypass);
  expect(edgeFetch).toHaveBeenCalledTimes(1);
});

it("uses the Kit document only while the request is marked for edge rendering", async () => {
  const request = new Request(url);
  const event = { request, url: new URL(url), route: { id: "/privacy" } };
  const deps = {
    appUrl: origin,
    honoFetch: async () => new Response("ordinary privacy"),
    resolve: async () => new Response("Kit privacy"),
  };
  const dispatch = () => dispatchHookRequest(event, deps);

  expect(await (await dispatch()).text()).toBe("ordinary privacy");
  expect(await (await renderPrivacyAtEdge(request, dispatch)).text()).toBe("Kit privacy");
  expect(await (await dispatch()).text()).toBe("ordinary privacy");
});

it.each([
  {
    name: "unavailable",
    respond: () => Promise.reject(new Error("entrypoint missing after rollback")),
  },
  { name: "non-Kit", respond: async () => new Response("other renderer") },
])("falls back to the original request when the edge response is $name", async ({ respond }) => {
  const request = new Request(url);
  const { env, originFetch } = bindings(respond);

  expect(await (await router.fetch(request, env)).text()).toBe("ordinary privacy");
  expect(originFetch).toHaveBeenCalledExactlyOnceWith(request);
});
