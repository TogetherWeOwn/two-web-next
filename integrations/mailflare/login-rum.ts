interface RumBindings {
  APP_URL?: string;
  MAILFLARE_RUM_ENABLED?: string;
  MAILFLARE_RUM_SITE_TOKEN?: string;
}

const productionOrigin = "https://webmail.two.gg";
const testSiteOrigin =
  /^https:\/\/ts-two-web-next-[a-z0-9]{1,32}-mailflare\.[a-z0-9-]+\.workers\.dev$/;
const scriptOrigin = "https://static.cloudflareinsights.com";
const collectorOrigin = "https://cloudflareinsights.com";

function loader(token: string): string {
  return `<script>
(() => {
  const { origin, href } = location;
  const { referrer } = document;
  if (href !== origin + "/login" || navigator.globalPrivacyControl === true ||
      (referrer && referrer !== origin + "/" && referrer !== href)) return;
  try {
    if (localStorage.getItem("mailflare-session-token") !== null) return;
  } catch {
    return; // A blocked storage read leaves auth state uncertain.
  }
  const script = document.createElement("script");
  script.src = "${scriptOrigin}/beacon.min.js";
  script.type = "module";
  script.crossOrigin = "anonymous";
  script.referrerPolicy = "no-referrer";
  script.setAttribute("data-cf-beacon", '${JSON.stringify({ token, spa: false })}');
  document.head.append(script);
})();
</script>`;
}

export function withLoginRum(request: Request, response: Response, env: RumBindings): Response {
  const token = env.MAILFLARE_RUM_SITE_TOKEN;
  if (env.MAILFLARE_RUM_ENABLED !== "true" || !token || !/^[a-f0-9]{32}$/.test(token))
    return response;

  const origin = env.APP_URL && testSiteOrigin.test(env.APP_URL) ? env.APP_URL : productionOrigin;
  const login = `${origin}/login`;
  const referrer = request.headers.get("Referer");
  if (
    request.url !== login ||
    request.method !== "GET" ||
    request.headers.get("Sec-Fetch-Dest") !== "document" ||
    request.headers.get("Sec-Fetch-Mode") !== "navigate" ||
    request.headers.has("Sec-GPC") ||
    request.headers.has("Authorization") ||
    request.headers.has("RSC") ||
    /(?:^|[;,])\s*ep_/i.test(request.headers.get("Cookie") ?? "") ||
    (referrer && referrer !== `${origin}/` && referrer !== login) ||
    response.status !== 200 ||
    response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "text/html"
  )
    return response;

  const headers = new Headers(response.headers);
  const csp = headers.get("Content-Security-Policy");
  if (!csp || csp.includes(",")) return response;
  const directives = csp.split(";").map((directive) => directive.trim());
  const script = directives.findIndex((directive) => directive.startsWith("script-src "));
  const connect = directives.findIndex((directive) => directive.startsWith("connect-src "));
  if (script < 0 || connect < 0) return response;
  directives[script] += ` ${scriptOrigin}`;
  directives[connect] += ` ${collectorOrigin}`;
  headers.set("Content-Security-Policy", directives.join("; "));
  headers.set("Cache-Control", "private, no-store");
  headers.delete("ETag");
  headers.delete("Content-Length");

  let inserted = false;
  return new HTMLRewriter()
    .on("template[data-mailflare-signed-out]", {
      element(marker) {
        // Only the successfully rendered sign-in page can supply this marker.
        if (inserted) return;
        inserted = true;
        marker.after(loader(token), { html: true });
      },
    })
    .transform(new Response(response.body, { status: response.status, headers }));
}
