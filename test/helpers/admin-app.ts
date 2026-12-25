import type { AdminOverrides } from "../../src/admin/guard";
import { operatorFallback } from "../../src/admin/kit-operator-fallback";
import type { Env } from "../../src/env";
import { decodeRoutePath } from "../../src/http/path";
import { selectRequestId } from "../../src/http/request-log";
import type { SessionStore } from "../../src/sessions";
import { siteApp } from "./site-app";

export function adminApp(overrides: AdminOverrides | SessionStore = {}) {
  const { db, sessionStore }: AdminOverrides =
    "get" in overrides ? { sessionStore: overrides } : overrides;
  return {
    request<T extends Env>(
      input: string | Request | URL,
      init: RequestInit | undefined,
      bindings: T,
    ) {
      const url = new URL(input instanceof Request ? input.url : input, bindings.APP_URL);
      const relative = url.pathname !== "/admin" && !url.pathname.startsWith("/admin/");
      if (relative) url.pathname = url.pathname === "/" ? "/admin" : "/admin" + url.pathname;
      const request =
        input instanceof Request
          ? relative
            ? new Request(url, input)
            : input
          : new Request(url, init);
      // Short panel paths model a submission from within the panel. Keep explicit
      // Origin and Fetch Metadata untouched, including intentionally invalid values.
      if (
        relative &&
        request.method !== "GET" &&
        request.method !== "HEAD" &&
        !request.headers.has("origin") &&
        !request.headers.has("sec-fetch-site")
      )
        request.headers.set("origin", bindings.APP_URL);
      const env = Object.create(bindings);
      if (sessionStore)
        Object.defineProperty(env, "SESSION_STORE", { value: sessionStore, enumerable: true });
      if (db) Object.defineProperty(env, "ADMIN_DB", { value: db, enumerable: true });
      return siteApp.fetch(request, env);
    },
  };
}

/** Exercise the operator's own admission, even for requests the outer host check rejects. */
export function operatorApp(store: SessionStore) {
  async function fetch(request: Request, bindings: Env) {
    const env = { ...bindings, SESSION_STORE: store };
    const path = decodeRoutePath(new URL(request.url).pathname);
    const target = operatorFallback(
      request,
      env,
      path,
      selectRequestId(request.headers.get("cf-ray")),
    );
    if (!target) throw new Error("Missing operator endpoint for " + path);
    return target.respond();
  }
  return {
    fetch,
    request<T extends Env>(input: string | Request, init: RequestInit | undefined, env: T) {
      return fetch(input instanceof Request ? input : new Request(input, init), env);
    },
  };
}
