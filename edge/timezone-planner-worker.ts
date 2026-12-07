import { isCleanPlannerDocument } from "../src/timezone-planner-edge";

type Env = { APP_URL: string; ORIGIN: Fetcher; PLANNER: Fetcher };

export default {
  async fetch(request, env) {
    if (isCleanPlannerDocument(request, env.APP_URL)) {
      try {
        const response = await env.PLANNER.fetch(request);
        if (response.status < 500 && response.status !== 404) return response;
        await response.body?.cancel();
      } catch {
        // A rollback can restore an app version that predates the entrypoint.
      }
    }
    const origin = await env.ORIGIN.fetch(request);
    const response = new Response(origin.body, origin);
    response.headers.set("x-two-planner-cache", "bypass");
    if (!response.headers.get("cache-control")?.startsWith("private,")) {
      response.headers.set("cache-control", "private, no-store");
    }
    return response;
  },
} satisfies ExportedHandler<Env>;
