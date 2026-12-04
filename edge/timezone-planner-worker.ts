import { isCleanPlannerDocument } from "../src/timezone-planner-edge";

type Env = {
  APP_URL: string;
  ORIGIN: Fetcher;
  PLANNER: Fetcher;
};

export default {
  async fetch(request, env) {
    if (isCleanPlannerDocument(request, env.APP_URL)) {
      try {
        return await env.PLANNER.fetch(request);
      } catch {
        // A rollback can restore an app version that predates the entrypoint.
        console.warn("Planner edge entrypoint unavailable. Returning to app placement.");
      }
    }
    return env.ORIGIN.fetch(request);
  },
} satisfies ExportedHandler<Env>;
