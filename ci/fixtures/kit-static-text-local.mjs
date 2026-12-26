import assert from "node:assert/strict";
import { readEventMarkdown } from "../../src/ai-friendly/event-markdown.ts";
import {
  EVENT_MARKDOWN_ENDPOINT_ID,
  EVENTS_MARKDOWN_PATH,
  KIT_EVENT_MARKDOWN_ROUTES,
  kitEventMarkdownKey,
} from "../../src/ai-friendly/kit-event-markdown-routes.ts";
import { renderNotFoundDocument } from "../../src/error-responses.ts";
import { observeHttpRequest } from "../../src/http/request-observation.ts";
import { dispatchHookRequest } from "../../src/route-ownership.ts";
import { fetchKitStaticText, KIT_STATIC_TEXT_FAMILY } from "../../src/static-public.ts";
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
let total = 0;
let sessionReads = 0;
await assertStaticTextParity((request, env) => {
  total++;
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
        apiFamilies: [KIT_STATIC_TEXT_FAMILY, { flag: "true", routes: KIT_EVENT_MARKDOWN_ROUTES }],
        sessionFor: () => {
          sessionReads++;
          throw new Error("Static endpoints must not call the session bridge");
        },
        publicEnv: env,
        notFoundPage: () => renderNotFoundDocument(),
        resolve: (event) => {
          kit++;
          if (route.id === EVENTS_MARKDOWN_PATH || route.id === EVENT_MARKDOWN_ENDPOINT_ID) {
            return readEventMarkdown(
              event.request,
              env,
              event.locals.requestId,
              route.id === EVENTS_MARKDOWN_PATH
                ? undefined
                : () => kitEventMarkdownKey(event.request) ?? "",
            );
          }
          return fetchKitStaticText(event.request, env, event.locals.requestId, route.id);
        },
      },
    );
  return observeHttpRequest(request, env.CF_VERSION_METADATA, dispatch, route.id);
});
assert.equal(sessionReads, 0, "static endpoints never called the session bridge");
console.log(
  `PASS static text and vanity synthetic parity (${total} requests, ${kit} direct Kit routes)`,
);
