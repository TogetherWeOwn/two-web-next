import { isPageRequest } from "./helpers/fetch-app";
import { siteApp } from "./helpers/site-app";
import rawApp from "../src/index";

export { FALLBACK_INVITE } from "../src/index";

const request: typeof rawApp.request = (input, init, bindings, executionCtx) => {
  if (typeof input === "string" && input.startsWith("/")) {
    const appUrl = bindings && "APP_URL" in bindings ? bindings.APP_URL : undefined;
    if (!appUrl) throw new Error("Relative test app requests require bindings.APP_URL");
    input = new URL(input, appUrl).toString();
  }
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  if (method === "GET" || method === "HEAD") {
    const req = new Request(input, init);
    if (isPageRequest(req)) return siteApp.fetch(req, bindings, executionCtx);
  }
  return rawApp.request(input, init, bindings, executionCtx);
};

export default { request };
