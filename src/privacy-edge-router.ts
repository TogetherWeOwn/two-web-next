import { isCleanPrivacyDocument } from "./privacy-edge-request";

type Env = { APP_URL: string; ORIGIN: Fetcher; PRIVACY: Fetcher };

export default {
  async fetch(request: Request, env: Env) {
    if (isCleanPrivacyDocument(request, env.APP_URL)) {
      try {
        const response = await env.PRIVACY.fetch(request);
        if (
          response.status === 200 &&
          response.headers.get("x-two-renderer") === "kit" &&
          response.headers.get("x-sveltekit-page") === "true"
        ) {
          return response;
        }
        void response.body?.cancel().catch(() => undefined);
      } catch {
        // A serving app rollback can predate the named entrypoint.
        return env.ORIGIN.fetch(request);
      }
    }
    return env.ORIGIN.fetch(request);
  },
} satisfies ExportedHandler<Env>;
