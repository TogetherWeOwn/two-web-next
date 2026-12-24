import worker from "../../src/worker";
import type { JobsEnv } from "../../src/env";
import { createMemorySessionStore } from "../../src/sessions";
import { knownRoster } from "../helpers/known-roster";

const store = createMemorySessionStore();
export default {
  fetch(request: Request, env: JobsEnv, ctx: ExecutionContext) {
    return worker.fetch(
      request,
      { ...env, SESSION_STORE: store, ROSTER_STORE: knownRoster } as JobsEnv,
      ctx,
    );
  },
};
