import { withEnv } from "cloudflare:workers";
import worker from "../../src/worker";
import type { JobsEnv } from "../../src/env";
import { createMemorySessionStore } from "../../src/sessions";
import { knownRoster } from "../helpers/known-roster";

const store = createMemorySessionStore();
export default {
  fetch(request: Request, env: JobsEnv, ctx: ExecutionContext) {
    const bindings = { ...env, SESSION_STORE: store, ROSTER_STORE: knownRoster };
    return withEnv(bindings, () => worker.fetch(request, bindings, ctx)) as Promise<Response>;
  },
};
