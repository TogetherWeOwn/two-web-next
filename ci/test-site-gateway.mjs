import { createHash, timingSafeEqual } from "node:crypto";
import worker from "./_worker.js";
export default {
  fetch(request, env, ctx) {
    const key = request.headers.get("x-two-test-site-key");
    if (!/^[a-f0-9]{64}$/.test(key ?? "") || !/^[a-f0-9]{64}$/.test(env.TEST_SITE_KEY_SHA256 ?? ""))
      return new Response(null, { status: 404 });
    const digest = createHash("sha256").update(key).digest();
    if (!timingSafeEqual(digest, Buffer.from(env.TEST_SITE_KEY_SHA256, "hex")))
      return new Response(null, { status: 404 });
    const headers = new Headers(request.headers);
    headers.delete("x-two-test-site-key");
    return worker.fetch(new Request(request, { headers }), env, ctx);
  },
};
