import { describe, expect, it, vi } from "vitest";
import { PLANNER_CACHE, PLANNER_PATH, planSquad } from "../src/timezone-planner";
import { renderPlannerWithEdgeCache } from "../src/timezone-planner-edge";

const origin = "https://next.example.test";
const url = `${origin}${PLANNER_PATH}`;
const version = { id: "11111111-2222-4333-8444-555555555555" };

function document(date: string, init?: ResponseInit) {
  const headers = new Headers({
    "cache-control": PLANNER_CACHE,
    "content-type": "text/html",
    "x-sveltekit-page": "true",
  });
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  return new Response(`<form><input type="date" value="${date}"></form>`, { ...init, headers });
}

function fixture(instant = "2027-01-10T05:59:58Z") {
  let time = Date.parse(instant);
  const entries = new Map<string, Response>();
  const pending: Promise<void>[] = [];
  const match = vi.fn(async (key: Request) => entries.get(key.url)?.clone());
  const put = vi.fn(async (key: Request, response: Response) => {
    entries.set(key.url, new Response(await response.text(), response));
  });
  const edge = {
    open: vi.fn(async () => ({ match, put })),
    waitUntil: (work: Promise<void>) => pending.push(work),
  };
  const render = vi.fn(async (request: Request) => {
    const { date } = planSquad(new URL(request.url).searchParams, time);
    return document(date);
  });
  return {
    edge,
    match,
    put,
    render,
    async send(request = new Request(url), metadata: { id?: unknown } = version) {
      const response = await renderPlannerWithEdgeCache(
        { request, appUrl: origin, metadata, renderer: "kit", edge },
        () => render(request),
        () => time,
      );
      await Promise.all(pending.splice(0));
      const { headers } = response;
      const status = headers.get("x-two-planner-cache");
      return { status, html: await response.text(), headers };
    },
    setTime: (value: string) => {
      time = Date.parse(value);
    },
  };
}

describe("planner document edge cache", () => {
  it("shares only the version's current default Saturday", async () => {
    const planner = fixture();
    const cold = await planner.send();
    expect(cold.status).toBe("miss");
    expect(cold.html).toContain('value="2027-01-09"');
    expect(cold.headers.get("cache-control")).toBe(PLANNER_CACHE);
    const warm = await planner.send();
    expect(warm).toMatchObject({ status: "hit", html: cold.html });
    expect(warm.headers.get("cache-control")).toBe(PLANNER_CACHE);
    expect(planner.render).toHaveBeenCalledTimes(1);
    const [key, stored] = planner.put.mock.calls[0]!;
    expect(stored.headers.get("cache-control")).toBe("public, max-age=300");
    expect([...key.headers]).toEqual([]);

    planner.setTime("2027-01-10T06:00:00Z");
    const sunday = await planner.send();
    expect(sunday.status).toBe("miss");
    expect(sunday.html).toContain('value="2027-01-16"');
    expect(await planner.send()).toMatchObject({ status: "hit", html: sunday.html });

    const nextVersion = { id: "21111111-2222-4333-8444-555555555555" };
    expect((await planner.send(new Request(url), nextVersion)).status).toBe("miss");
    expect((await planner.send(new Request(url), nextVersion)).status).toBe("hit");
    expect(planner.put).toHaveBeenCalledTimes(3);
    expect((await planner.send(new Request(url), {})).status).toBe("bypass");
  });

  it("preserves private browser reuse only when it ends before Central rollover", async () => {
    const planner = fixture("2027-07-11T04:54:59Z");
    const miss = await planner.send();
    expect(miss.headers.get("cache-control")).toBe("private, max-age=300");
    expect(miss.headers.get("vary")?.split(", ")).toEqual(
      expect.arrayContaining(["Accept", "Authorization", "Cookie", "Sec-GPC"]),
    );
    const lookup = planner.match.getMockImplementation()!;
    planner.match.mockImplementationOnce(async (key) => {
      const cached = (await lookup(key))!;
      for (const header of ["age", "cf-cache-status", "date", "expires"]) {
        cached.headers.set(header, "fixture");
      }
      return cached;
    });
    const hit = await planner.send();
    expect(hit.status).toBe("hit");
    expect(hit.headers.get("cache-control")).toBe("private, max-age=300");
    for (const header of ["age", "cf-cache-status", "date", "expires"]) {
      expect(hit.headers.has(header)).toBe(false);
    }
    planner.setTime("2027-07-11T04:55:00Z");
    const beforeRollover = await planner.send();
    expect(beforeRollover.status).toBe("hit");
    expect(beforeRollover.headers.get("cache-control")).toBe(PLANNER_CACHE);
  });

  it("bypasses shared plans, credentials, privacy signals and unsupported requests", async () => {
    const planner = fixture();
    await planner.send();
    for (const request of [
      new Request(`${url}?date=2027-07-10&at=1815268800&region=uk`),
      new Request(`${url}?date=2027-07-10`),
      new Request(`${url}?utm_source=test`),
      new Request(`${url}?`),
      new Request(`${url}/`),
      new Request(`${url}/__data.json`),
      new Request(`${url}.md`),
      new Request(url.replace("next.", "other.")),
      new Request(url.replace("https:", "http:")),
      new Request(url, { method: "HEAD" }),
      new Request(url, { method: "POST" }),
      ...[
        { authorization: "Bearer fixture" },
        { cookie: "fixture=value" },
        { cookie: "" },
        { "sec-gpc": "1" },
        { "sec-fetch-mode": "cors" },
        { "sec-fetch-dest": "empty" },
        { accept: "application/json" },
        { accept: "text/html;q=0" },
        { "if-none-match": "*" },
        { "if-modified-since": "Fri, 09 Jan 2027 20:00:00 GMT" },
        { range: "bytes=0-100" },
        { "cache-control": "no-cache" },
        { "x-sveltekit-action": "true" },
        { "cf-access-jwt-assertion": "fixture" },
        { "sec-purpose": "prefetch" },
      ].map((headers) => new Request(url, { headers: new Headers(Object.entries(headers)) })),
    ]) {
      const result = await planner.send(request);
      expect(result.status).toBe("bypass");
      expect(result.headers.get("cache-control")).toBe(PLANNER_CACHE);
      if (request.url.includes("date=2027-07-10"))
        expect(result.html).toContain('value="2027-07-10"');
    }
    expect(planner.edge.open).toHaveBeenCalledTimes(1);
    expect(planner.put).toHaveBeenCalledTimes(1);
    expect((await planner.send()).status).toBe("hit");
  });

  it("serves a fresh document if a read or render crosses the Central boundary", async () => {
    const planner = fixture();
    await planner.send();
    const read = planner.match.getMockImplementation()!;
    planner.match.mockImplementationOnce(async (key) => {
      planner.setTime("2027-01-10T06:00:00Z");
      return read(key);
    });
    expect(await planner.send()).toMatchObject({
      status: "bypass",
      html: '<form><input type="date" value="2027-01-16"></form>',
    });
    expect(planner.put).toHaveBeenCalledTimes(1);
    expect((await planner.send()).status).toBe("miss");

    const duringRender = fixture();
    const render = duringRender.render.getMockImplementation()!;
    duringRender.render.mockImplementationOnce((request) => {
      duringRender.setTime("2027-01-10T06:00:00Z");
      return render(request);
    });
    expect((await duringRender.send()).status).toBe("bypass");
    expect(duringRender.put).not.toHaveBeenCalled();
  });

  it("keeps redirects, errors, incomplete documents and variable responses out of the cache", async () => {
    const planner = fixture();
    for (const init of [
      { status: 302, headers: { location: "/next" } },
      { status: 404 },
      { status: 206, headers: { "content-range": "bytes 0-5/100" } },
      { headers: { "content-type": "application/json" } },
      { headers: { "clear-site-data": '"cookies"' } },
      { headers: { "set-cookie": "fixture=value" } },
      { headers: { vary: "Accept-Language" } },
      { headers: { "x-request-id": "fixture" } },
      { headers: { "x-sveltekit-page": "false" } },
      { headers: { "cache-control": "no-store" } },
    ]) {
      planner.render.mockResolvedValueOnce(document("2027-01-09", init as ResponseInit));
      expect((await planner.send()).status).toBe("bypass");
    }
    expect(planner.put).not.toHaveBeenCalled();
  });

  it("serves SSR if edge reads or writes fail", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const planner = fixture();
      planner.edge.open.mockRejectedValueOnce(new Error("unavailable"));
      expect((await planner.send()).status).toBe("bypass");
      planner.put.mockRejectedValueOnce(new Error("unavailable"));
      expect((await planner.send()).status).toBe("miss");
      expect((await planner.send()).status).toBe("miss");
      expect((await planner.send()).status).toBe("hit");
      expect(warn.mock.calls).toEqual([
        ["Planner edge cache lookup failed."],
        ["Planner edge cache write failed."],
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});
