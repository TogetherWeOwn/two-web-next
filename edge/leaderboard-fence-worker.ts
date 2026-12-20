/**
 * Withholds the member leaderboard while a Web version that ignores Discord,
 * analytics and staff hides can serve it. See scripts/leaderboard-fence.sh.
 */
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Leaderboard unavailable</title></head><body><main><h1>The leaderboard is unavailable right now</h1><p>Please try again later.</p><p><a href="/">Back to the lobby</a></p></main></body></html>`;

export default {
  fetch: () =>
    new Response(page, {
      status: 503,
      headers: {
        "cache-control": "private, no-store",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        "content-type": "text/html; charset=utf-8",
        "x-content-type-options": "nosniff",
        "x-leaderboard-fence": "on",
        "x-robots-tag": "noindex",
      },
    }),
};
