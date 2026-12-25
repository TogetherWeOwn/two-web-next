import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { formFields, requestContext } from "../src/http/context";
import { limitRequestBody } from "../src/http/body-limit";

const url = "https://example.com/events?trap=&trap=filled";
const env = {} as Env;
describe("Fetch request state", () => {
  it("uses the capped body and retains duplicate query and form traps", async () => {
    const c = requestContext(
      new Request(url, {
        method: "POST",
        body: new URLSearchParams("trap=&trap=filled&tag[]=one&__proto__=x"),
      }),
      { env },
    );
    const result = await limitRequestBody(c.req.raw, "action");
    if (!result.ok) throw new Error("small body rejected");
    c.req.raw = result.request;
    expect(c.req.queries("trap")).toEqual(["", "filled"]);
    expect(c.req.queries("absent")).toBeUndefined();
    const admin = await formFields(c.req.raw.clone());
    expect(admin.trap).toBe("filled");
    expect(admin["tag[]"]).toEqual(["one"]);
    expect(Object.getPrototypeOf(admin)).toBeNull();
    expect((await formFields(c.req.raw, true)).trap).toEqual(["", "filled"]);
  });
  it("keeps both rotation cookies and private headers when an audit replaces a buffered response", async () => {
    const c = requestContext(new Request(url), { env });
    c.header("cache-control", "private, no-store");
    c.res = await c.html(Promise.resolve("private data"), 200);
    c.header("set-cookie", "first=a", { append: true });
    c.header("set-cookie", "second=b", { append: true });
    c.res = c.json({ error: "unavailable" }, 503);
    expect(c.res.headers.getSetCookie()).toEqual(["first=a", "second=b"]);
    expect(c.res.headers.get("cache-control")).toBe("private, no-store");
    expect(c.res.headers.get("content-type")).toBe("application/json");
    expect(c.res.status).toBe(503);
    expect(await c.res.json()).toEqual({ error: "unavailable" });
  });
});
