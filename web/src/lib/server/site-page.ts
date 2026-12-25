import { getRequestEvent } from "$app/server";
import { readResponseText } from "../../../../lib/response-body.mjs";
import type { SitePage } from "../../../../src/site-page";

type Pending = { page: SitePage; locals: App.Locals };

// Only a Request object created below can name a page, so a visitor who asks
// for /__site/* directly gets the ordinary 404.
const pending = new WeakMap<Request, Pending>();

export function pendingSitePage(request: Request): Pending | undefined {
  return pending.get(request);
}

export async function renderKitSitePage(page: SitePage): Promise<string> {
  const event = getRequestEvent();
  const request = new Request(new URL(`/__site/${page.kind}`, event.url), {
    headers: { accept: "text/html" },
  });
  pending.set(request, { page, locals: event.locals });
  const response = await event.fetch(request);
  if (response.status !== 200) {
    throw new Error(`Site page ${page.kind} answered ${response.status}.`);
  }
  return readResponseText(response);
}
