import { siteApp } from "./helpers/site-app";

export { FALLBACK_INVITE } from "../src/invite";

const request: typeof siteApp.request = (input, init, bindings, executionCtx) => {
  if (typeof input === "string" && input.startsWith("/")) {
    const appUrl = bindings && "APP_URL" in bindings ? bindings.APP_URL : undefined;
    if (typeof appUrl !== "string" || !appUrl)
      throw new Error("Relative test app requests require bindings.APP_URL");
    input = new URL(input, appUrl).toString();
  }
  return siteApp.request(input, init, bindings, executionCtx);
};

export default { request };
