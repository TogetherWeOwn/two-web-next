import edge from "../../edge/events-worker";

type Bindings = Parameters<typeof edge.fetch>[1] & { PROOF_ORIGIN: string };

// The isolated app uses its own workers.dev hostname as its canonical URL.
// Rewrite only within this fixture so the app still applies its actual Kit
// ownership and host admission. Production passes the original URL through.
export default {
  fetch(request: Request, env: Bindings, ctx: ExecutionContext) {
    const origin = {
      fetch(forwarded: Request) {
        const url = new URL(forwarded.url);
        const target = new URL(url.pathname + url.search, env.PROOF_ORIGIN);
        const headers = new Headers(forwarded.headers);
        headers.set("host", target.host);
        return env.ORIGIN.fetch(new Request(new Request(target, forwarded), { headers }));
      },
    } as Fetcher;
    return edge.fetch(request, { ...env, ORIGIN: origin }, ctx);
  },
};
