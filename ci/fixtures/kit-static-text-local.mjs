import assert from "node:assert/strict";
import { EVENT_MARKDOWN_ENDPOINT_ID } from "../../src/ai-friendly/kit-event-markdown-routes.ts";
import app from "../../src/index.tsx";
import { observeHttpRequest } from "../../src/http/request-observation.ts";
import { dispatchHookRequest } from "../../src/route-ownership.ts";
import { fetchKitStaticText, KIT_STATIC_TEXT_ROUTES } from "../../src/static-public.ts";
import { installSitePageRenderer } from "../../src/site-page.ts";
import { buildSitePages } from "../../test/helpers/site-pages.ts";
import { assertStaticTextParity } from "./kit-static-text-parity.mjs";

const pages = await buildSitePages();
try {
  const { renderSitePage } = await import(pages.url);
  installSitePageRenderer(renderSitePage);
} finally {
  pages.cleanup();
}

let kit = 0;
let hono = 0;
let sessionReads = 0;
await assertStaticTextParity((request, env) => {
  const url = new URL(request.url);
  const suffix = "/__data.json";
  const isDataRequest = url.pathname.endsWith(suffix);
  if (isDataRequest) url.pathname = url.pathname.slice(0, -suffix.length);
  const path = decodeURI(url.pathname).replace(/\/$/, "");
  const route = { id: /^\/e\/[^/]+\.md$/.test(path) ? EVENT_MARKDOWN_ENDPOINT_ID : path };
  const dispatch = () =>
    dispatchHookRequest(
      { request, url, locals: {}, route, isDataRequest },
      {
        appUrl: env.APP_URL,
        apiFamilies: [{ flag: env.KIT_ROUTE_STATIC_TEXT, routes: KIT_STATIC_TEXT_ROUTES }],
        sessionFor: () => {
          sessionReads++;
          throw new Error("Static endpoints must not call the session bridge");
        },
        honoFetch: (original) => {
          assert.equal(original, request);
          hono++;
          return app.fetch(original, env);
        },
        resolve: (event) => {
          kit++;
          return fetchKitStaticText(event.request, env, event.locals.requestId);
        },
      },
    );
  return observeHttpRequest(request, env.CF_VERSION_METADATA, dispatch, route.id);
});
assert.equal(sessionReads, 0, "static endpoints never called the session bridge");
console.log(
  `PASS static text and vanity synthetic parity (${hono + kit} requests, ${hono} Hono, ${kit} Kit)`,
);
