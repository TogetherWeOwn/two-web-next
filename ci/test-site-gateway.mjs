import worker from "./_worker.js";

export default {
  fetch(request, env, ctx) {
    const headers = new Headers(request.headers);
    const key = headers.get("x-two-test-site-key");
    if (!/^[a-f0-9]{64}$/.test(key ?? "") || !env.TEST_SITE_KEY)
      return new Response(null, { status: 404 });
    const encode = new TextEncoder();
    if (!crypto.subtle.timingSafeEqual(encode.encode(key), encode.encode(env.TEST_SITE_KEY)))
      return new Response(null, { status: 404 });
    headers.delete("x-two-test-site-key");
    return worker.fetch(new Request(request, { headers }), env, ctx);
  },
};
