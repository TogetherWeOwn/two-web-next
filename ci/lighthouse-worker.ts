import { withEnv } from "cloudflare:workers";
import worker from "../src/worker";
import type { JobsEnv } from "../src/env";
import { lighthouseFixture } from "./lighthouse-fixture";

export default lighthouseFixture(
  (request, env, ctx) =>
    withEnv(env, () => worker.fetch(request, env as unknown as JobsEnv, ctx)) as Promise<Response>,
);
