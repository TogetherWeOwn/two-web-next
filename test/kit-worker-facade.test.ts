// Runtime design credit: Rick7C2, draft #2092 at eb1ba5d47e6d5a35a0a6deb2b7532b4c045865f3.
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  createKitWorkerFacade,
  KIT_WORKER_FACADE,
  preserveHonoDataResponse,
} from "../src/kit-worker-facade";

const env = { APP_URL: "https://togetherweown.com" };
const req = () => new Request("https://togetherweown.com/about");
const passthrough = async (_request: Request, response: Response) => response;

describe("createKitWorkerFacade", () => {
  it("delegates fetch once with the real adapter as receiver and unchanged arguments", async () => {
    const seen: unknown[] = [];
    const adapter = {
      async fetch(this: unknown, ...args: unknown[]) {
        seen.push(this, ...args);
        return new Response("ok");
      },
    };
    const protect = vi.fn(passthrough);
    const facade = createKitWorkerFacade(adapter, protect);
    const request = req();
    const ctx = {};
    const out = await facade.fetch(request, env, ctx as never);
    expect(seen).toEqual([adapter, request, env, ctx]);
    expect(seen[0]).toBe(adapter);
    expect(protect).toHaveBeenCalledTimes(1);
    expect(protect).toHaveBeenCalledWith(request, expect.any(Response), env);
    expect(await out.text()).toBe("ok");
  });

  it("returns the original Hono data response without a replay or body read", async () => {
    const request = new Request(`${env.APP_URL}/admin/__data.json`);
    const original = new Response("login required", {
      status: 302,
      headers: [
        ["location", "/auth/discord"],
        ["set-cookie", "first=1"],
        ["set-cookie", "second=2"],
      ],
    });
    const honoFetch = vi.fn(async (_request: Request) => original);
    const fetch = vi.fn(async (input: Request, _env: typeof env) => {
      const placeholder = preserveHonoDataResponse(input, await honoFetch(input));
      expect(placeholder.status).toBe(204);
      expect(placeholder.headers.has("location")).toBe(false);
      return placeholder;
    });
    const protect = vi.fn(passthrough);
    const out = await createKitWorkerFacade({ fetch }, protect).fetch(request, env);
    expect(out).toBe(original);
    expect(out.bodyUsed).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
    expect(honoFetch).toHaveBeenCalledExactlyOnceWith(request);
    expect(protect).not.toHaveBeenCalled();
    expect(preserveHonoDataResponse(request, original)).toBe(original);
  });

  it("allows the beacon on apex HTML carried through the Hono data response slot", async () => {
    const request = new Request(`${env.APP_URL}/about/__data.json`);
    const csp = "connect-src 'self'; script-src 'self'; frame-ancestors 'none'";
    const original = new Response("<p>Page not found</p>", {
      status: 404,
      headers: [
        ["content-type", "text/html; charset=UTF-8"],
        ["content-security-policy", csp],
        ["referrer-policy", "strict-origin"],
        ["set-cookie", "first=1"],
        ["set-cookie", "second=2"],
      ],
    });
    const protect = vi.fn(passthrough);
    const facade = createKitWorkerFacade(
      {
        fetch: async (input: Request, _env: typeof env) =>
          preserveHonoDataResponse(input, original),
      },
      protect,
    );
    const out = await facade.fetch(request, env);
    expect(out.status).toBe(404);
    expect(out.headers.get("content-security-policy")).toBe(
      "connect-src 'self'; script-src 'self' https://static.cloudflareinsights.com/beacon.min.js https://static.cloudflareinsights.com/beacon.min.js/; frame-ancestors 'none'",
    );
    expect(out.headers.get("referrer-policy")).toBe("strict-origin");
    expect(out.headers.getSetCookie()).toEqual(["first=1", "second=2"]);
    expect(original.headers.get("content-security-policy")).toBe(csp);
    expect(out.body).toBe(original.body);
    expect(out.bodyUsed).toBe(false);
    expect(protect).not.toHaveBeenCalled();
  });

  it("protects a replacement response instead of releasing a pending Hono response", async () => {
    const request = new Request(`${env.APP_URL}/admin/__data.json`);
    const original = new Response(null, { status: 302, headers: { location: "/auth/discord" } });
    const fatal = new Response("Internal Error", { status: 500 });
    const protect = vi.fn(passthrough);
    const facade = createKitWorkerFacade(
      {
        async fetch(input: Request, _env: typeof env) {
          preserveHonoDataResponse(input, original);
          return fatal;
        },
      },
      protect,
    );
    expect(await facade.fetch(request, env)).toBe(fatal);
    expect(protect).toHaveBeenCalledExactlyOnceWith(request, fatal, env);
    expect(preserveHonoDataResponse(request, original)).toBe(original);
  });

  it("runs other handlers with the adapter as receiver and keeps non-functions", () => {
    const adapter = {
      name: "adapter",
      scheduled(this: unknown, id: string) {
        return [this, id];
      },
      fetch: async () => new Response("x"),
    };
    const facade = createKitWorkerFacade(adapter, passthrough);
    const [receiver, id] = facade.scheduled("a") as [unknown, string];
    expect(receiver).toBe(adapter);
    expect(id).toBe("a");
    expect(facade.name).toBe("adapter");
    expect(Object.getPrototypeOf(facade)).toBe(Object.getPrototypeOf(adapter));
    expect(facade[KIT_WORKER_FACADE as never]).toBe(true);
  });

  it("wraps inherited fetch and binds inherited handlers and accessors", async () => {
    class Adapter {
      name = "adapter";
      get label() {
        return this === adapter ? this.name : "wrong";
      }
      scheduled() {
        return this;
      }
      async fetch(_request: Request, _env: typeof env) {
        return new Response(this.name);
      }
    }
    const adapter = new Adapter();
    const protect = vi.fn(passthrough);
    const facade = createKitWorkerFacade(adapter, protect);
    expect(facade.label).toBe("adapter");
    expect(facade.scheduled()).toBe(adapter);
    expect(await (await facade.fetch(req(), env)).text()).toBe("adapter");
    expect(protect).toHaveBeenCalledTimes(1);
  });

  it("binds getter-provided handlers to the adapter", () => {
    class Adapter {
      #name = "adapter";
      get scheduled() {
        return function (this: Adapter) {
          return this.#name;
        };
      }
      fetch() {
        return new Response("x");
      }
    }
    const facade = createKitWorkerFacade(new Adapter(), passthrough);
    expect(facade.scheduled()).toBe("adapter");
  });

  it("returns a promise for a synchronous adapter with its arguments preserved", async () => {
    const adapter = {
      fetch(request: Request, _env: typeof env, label: string) {
        return new Response(`${request.method}:${label}`);
      },
    };
    const result = createKitWorkerFacade(adapter, passthrough).fetch(req(), env, "ok");
    expectTypeOf(result).toEqualTypeOf<Promise<Response>>();
    expect(result).toBeInstanceOf(Promise);
    expect(await (await result).text()).toBe("GET:ok");
  });

  it("does not consume or lock the returned stream", async () => {
    const response = new Response("streamed");
    const facade = createKitWorkerFacade(
      { fetch: async (..._args: unknown[]) => response },
      passthrough,
    );
    const out = await facade.fetch(req(), env);
    expect(out).toBe(response);
    expect(out.bodyUsed).toBe(false);
    expect(out.body?.locked).toBe(false);
  });

  it("propagates adapter and protector failures without a replay", async () => {
    const boom = new Error("boom");
    const fetch = vi.fn(async (..._args: unknown[]) => {
      throw boom;
    });
    const protect = vi.fn(passthrough);
    await expect(createKitWorkerFacade({ fetch }, protect).fetch(req(), env)).rejects.toBe(boom);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(protect).not.toHaveBeenCalled();
  });

  it("rejects bad requests, responses and env after at most one delegation", async () => {
    const fetch = vi.fn(async (..._args: unknown[]) => new Response("x"));
    const facade = createKitWorkerFacade({ fetch }, passthrough);
    await expect(facade.fetch({} as Request, env)).rejects.toThrow("must be a Request");
    expect(fetch).not.toHaveBeenCalled();
    await expect(facade.fetch(req(), {} as never)).rejects.toThrow("APP_URL");
    expect(fetch).toHaveBeenCalledTimes(1);
    const bad = createKitWorkerFacade(
      { fetch: async (..._args: unknown[]) => "no" as never },
      passthrough,
    );
    await expect(bad.fetch(req(), env)).rejects.toThrow("must return a Response");
  });

  it("rejects malformed and duplicate adapters", () => {
    for (const bad of [null, undefined, "x", () => 1, {}, { fetch: 1 }]) {
      expect(() => createKitWorkerFacade(bad as never, passthrough)).toThrow(TypeError);
    }
    const facade = createKitWorkerFacade({ fetch: async () => new Response("x") }, passthrough);
    expect(() => createKitWorkerFacade(facade, passthrough)).toThrow("already wrapped");
  });
});
