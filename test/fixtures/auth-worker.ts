import worker from "../../src/worker";
import type { JobsEnv } from "../../src/env";
import { createMemorySessionStore } from "../../src/sessions";

const store = createMemorySessionStore();
export default {
  fetch(request: Request, env: JobsEnv, ctx: ExecutionContext) {
    return worker.fetch(request, { ...env, SESSION_STORE: store } as JobsEnv, ctx);
  },
};
