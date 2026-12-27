import { server } from "#session-server";
import { worker } from "../../test/helpers/cloudflare-workers";
import { protectKitWorkerResponse } from "../../src/kit-worker-response";
import { profilesApp } from "../../src/profiles/routes";
import { kitProfileDeps as defaults } from "../../src/profiles/kit";

export { resolveKitProfile } from "../../src/profiles/kit";

export function kitProfileDeps(env) {
  return {
    ...defaults(env),
    storeFor: async () => env.profileDeps.store,
    statsFor: env.profileDeps.stats,
  };
}

export const kitAccessSink = (env) => async () => env.profileDeps.accessLog;

let started;
export function profilePages(profileDeps) {
  return {
    writes: profilesApp(profileDeps),
    async request(url, init, env) {
      started ??= server.init({ env: {} });
      await started;
      const request = new Request(url, init);
      const response = await worker.run({ env: { ...env, profileDeps } }, () =>
        server.respond(request, { getClientAddress: () => "127.0.0.1" }),
      );
      return protectKitWorkerResponse(request, response, env);
    },
  };
}
