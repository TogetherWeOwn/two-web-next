import { describe, expect, it } from "vitest";
import {
  assertRouteInventory,
  assertRouteReferences,
  routeInventory,
  type RouteInventoryEntry,
} from "./helpers/route-inventory";

const saved: RouteInventoryEntry[] = [{ method: "GET", path: "/known", auth: "public" }];

describe("route inventory diagnostics", () => {
  it("rejects a newly registered route with update instructions", () => {
    const actual = [...saved, { method: "POST", path: "/dummy", auth: "public" }];
    expect(() => assertRouteInventory(actual, saved)).toThrow(
      "Added route: POST /dummy (auth: public)",
    );
    expect(() => assertRouteInventory(actual, saved)).toThrow(
      "Update test/fixtures/route-inventory.json",
    );
  });

  it("reports deleted routes", () => {
    expect(() => assertRouteInventory([], saved)).toThrow("Removed route: GET /known");
  });

  it("reports auth-class drift", () => {
    expect(() => assertRouteInventory([{ ...saved[0]!, auth: "session" }], saved)).toThrow(
      "Auth changed: GET /known: public -> session",
    );
  });

  it("rejects duplicate inventory entries", () => {
    expect(() => assertRouteInventory(saved, [...saved, ...saved])).toThrow(
      "Duplicate method/path in route-inventory.json",
    );
  });

  it("reports a method change as a removed and an added route", () => {
    const changed = [{ ...saved[0]!, method: "POST" }];
    expect(() => assertRouteInventory(changed, saved)).toThrow("Added route: POST /known");
    expect(() => assertRouteInventory(changed, saved)).toThrow("Removed route: GET /known");
  });

  it("rejects duplicate extracted endpoints", () => {
    expect(() => assertRouteInventory([...saved, ...saved], saved)).toThrow(
      "Duplicate method/path in live routes",
    );
  });

  it("reviews auth status and recovery as public, not session-authentication gates", () => {
    expect(
      routeInventory([
        { method: "GET", path: "/auth/status" },
        { method: "GET", path: "/auth/recover" },
      ]),
    ).toEqual([
      { method: "GET", path: "/auth/recover", auth: "public" },
      { method: "GET", path: "/auth/status", auth: "public" },
    ]);
  });

  it("classifies only the exact operator override path before the moderator catch-all", () => {
    expect(
      routeInventory([
        ...["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map((method) => ({
          method,
          path: "/admin/ops-overrides",
        })),
        { method: "ALL", path: "/admin/*" },
        { method: "GET", path: "/admin" },
        { method: "GET", path: "/admin/ops-overrides/export" },
      ]),
    ).toEqual([
      { method: "ALL", path: "/admin/*", auth: "moderator" },
      { method: "DELETE", path: "/admin/ops-overrides", auth: "ops-control-bearer" },
      { method: "GET", path: "/admin", auth: "moderator" },
      { method: "GET", path: "/admin/ops-overrides", auth: "ops-control-bearer" },
      { method: "GET", path: "/admin/ops-overrides/export", auth: "moderator" },
      { method: "OPTIONS", path: "/admin/ops-overrides", auth: "ops-control-bearer" },
      { method: "PATCH", path: "/admin/ops-overrides", auth: "ops-control-bearer" },
      { method: "POST", path: "/admin/ops-overrides", auth: "ops-control-bearer" },
      { method: "PUT", path: "/admin/ops-overrides", auth: "ops-control-bearer" },
    ]);
  });

  it("counts a method/path once and keeps hook and wildcard method boundaries", () => {
    expect(
      routeInventory([
        { method: "ALL", path: "/*" },
        { method: "POST", path: "/known" },
        { method: "POST", path: "/known" },
        { method: "ALL", path: "/fallback" },
      ]),
    ).toEqual([
      { method: "ALL", path: "/*", auth: "middleware" },
      { method: "ALL", path: "/fallback", auth: "public" },
      { method: "POST", path: "/known", auth: "public" },
    ]);
  });

  it.each([
    ["GET", "/files/:name{[^ ]+}"],
    ["VERSION-CONTROL", "/documents/:id"],
    ["X1_!+", "/documents/:id"],
  ])("preserves exact fields and references for %s %s", (method, path) => {
    const expected = [{ method, path, auth: "public" }];
    expect(routeInventory([{ method, path }])).toEqual(expected);
    const tests = { "test/endpoint.test.ts": `// route-inventory: ${method} ${path}\r\n` };
    const docs = { "docs/url-freeze.md": `| \`${method} ${path}\` | mapped |` };
    expect(() => assertRouteReferences(expected, tests, docs)).not.toThrow();
    expect(() => assertRouteReferences([], tests, docs)).toThrow(
      `Stale test reference: ${method} ${path}`,
    );
    expect(() => assertRouteReferences(expected, tests, {})).toThrow(
      `Missing parity/URL entry: ${method} ${path}`,
    );
    expect(() => assertRouteReferences(expected, {}, docs)).toThrow(
      `Missing test reference: ${method} ${path}`,
    );
  });

  it("does not treat a truncated whitespace-containing pattern as an exact reference", () => {
    const inventory = [{ method: "GET", path: "/files/:name{[^ ]+}", auth: "public" }];
    expect(() =>
      assertRouteReferences(
        inventory,
        { "test/endpoint.test.ts": "// route-inventory: GET /files/:name{[^" },
        { "docs/parity.md": "`GET /files/:name{[^`" },
      ),
    ).toThrow("Missing test reference: GET /files/:name{[^ ]+}");
    expect(() =>
      assertRouteReferences(
        inventory,
        { "test/endpoint.test.ts": "// route-inventory: GET /files/:name{[^ ]+}" },
        { "docs/parity.md": "`GET /files/:name{[^`" },
      ),
    ).toThrow("Missing parity/URL entry: GET /files/:name{[^ ]+}");
  });

  it("requires explicit method/pattern references, not URL substrings or another verb", () => {
    const docs = { "docs/parity.md": "| `GET /known` | mapped |" };
    for (const source of [
      "app.request('/known')",
      "// route-inventory: POST /known",
      "// route-inventory: GET /known-extra",
    ]) {
      expect(() => assertRouteReferences(saved, { "test/endpoint.test.ts": source }, docs)).toThrow(
        "Missing test reference: GET /known",
      );
    }
  });

  it("reports deleted test references with repair instructions", () => {
    expect(() => assertRouteReferences(saved, {}, { "docs/parity.md": "`GET /known`" })).toThrow(
      "Add // route-inventory: METHOD /pattern",
    );
  });

  it("requires an exact documented method/path, not a wildcard or method mismatch", () => {
    for (const doc of ["`GET /known-extra`", "`POST /known`", "`GET /*`", "GET /known"]) {
      expect(() =>
        assertRouteReferences(
          saved,
          { "test/endpoint.test.ts": "// route-inventory: GET /known" },
          { "docs/parity.md": doc },
        ),
      ).toThrow("Missing parity/URL entry: GET /known");
    }
  });

  it("accepts a reference in either doc and checks stale test declarations", () => {
    const tests = { "test/endpoint.test.ts": "// route-inventory: GET /known\r\n" };
    const docs = { "docs/parity.md": "", "docs/url-freeze.md": "`GET /known`" };
    expect(() => assertRouteReferences(saved, tests, docs)).not.toThrow();
    expect(() => assertRouteReferences([], tests, docs)).toThrow(
      "Stale test reference: GET /known",
    );
  });

  it("ignores inventory ordering", () => {
    const second = { method: "POST", path: "/known", auth: "public" };
    expect(() => assertRouteInventory([...saved, second], [second, ...saved])).not.toThrow();
  });
});
