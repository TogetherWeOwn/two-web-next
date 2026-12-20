import { GATE_HEADER, HIDES_APPLIED } from "../src/leaderboards/gate";

const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Leaderboard unavailable</title></head><body><main><h1>The leaderboard is unavailable right now</h1><p>Please try again later.</p><p><a href="/">Back to the lobby</a></p></main></body></html>`;

const applied = ({ headers }: Response) =>
  Object.entries(HIDES_APPLIED).every(([name, value]) => headers.get(name) === value);

/**
 * Stays in front of /leaderboards/members for good. Whichever app version
 * answers, a response without proof that every hide was applied is withheld, so
 * a rollback or a revert needs no extra step. See docs/runbook.md, "Leaderboard gate".
 */
export default {
  async fetch(request: Request, env: { ORIGIN: Fetcher }) {
    const response = await env.ORIGIN.fetch(request).catch(() => null);
    if (response && applied(response)) {
      const passed = new Response(response.body, response);
      passed.headers.set(GATE_HEADER, "passed");
      return passed;
    }
    void response?.body?.cancel().catch(() => undefined);
    const headers = new Headers({
      "cache-control": "private, no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      [GATE_HEADER]: "withheld",
      "x-robots-tag": "noindex",
    });
    // The app replaces the viewer's session on page views. Without its cookie they are signed out.
    for (const cookie of response?.headers.getSetCookie() ?? []) {
      headers.append("set-cookie", cookie);
    }
    return new Response(page, { status: 503, headers });
  },
} satisfies ExportedHandler<{ ORIGIN: Fetcher }>;
