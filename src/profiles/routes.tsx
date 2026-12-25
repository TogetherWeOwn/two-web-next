import { Hono } from "hono";
import type { Env } from "../env";
import { memberGate, profileError, registerGate } from "./routes-gate";
import type { ProfileDeps, Vars } from "./routes-shared";
import { profileStores } from "./routes-stores";
import { registerWriteRoutes } from "./routes-writes";

export { PROFILE_WRITE_THROTTLE_PER_MINUTE } from "./routes-admission";
export type { ProfileDeps } from "./routes-shared";

export function profilesApp(deps: ProfileDeps = {}) {
  const app = new Hono<{ Bindings: Env; Variables: Vars }>();
  app.onError(profileError);
  const stores = profileStores(deps);
  registerGate(app, deps, stores);
  app.use("/leaderboards/members", memberGate(deps));
  registerWriteRoutes(app, deps, stores);
  return app;
}
