import { once } from "node:events";
import { createServer } from "node:http";
import { build } from "esbuild";
import { smokeFixtures } from "../fixtures/smoke-routes.mjs";

let securityTxtBuilderPromise = null;
function securityTxtBuilder() {
  securityTxtBuilderPromise ??= build({
    entryPoints: ["src/security-txt.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  }).then(
    async (bundle) =>
      (
        await import(
          `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
        )
      ).buildSecurityTxt,
  );
  return securityTxtBuilderPromise;
}

export async function startSmokeFixture(t, change = () => {}, extraFixtures = {}) {
  const requests = [];
  const buildSecurityTxt = await securityTxtBuilder();
  const server = createServer((request, response) => {
    requests.push({
      path: request.url,
      method: request.method,
      cookie: request.headers.cookie,
      host: request.headers.host,
      override: request.headers["cloudflare-workers-version-overrides"],
      fetchMetadata: ["mode", "dest", "site"].map((name) => request.headers[`sec-fetch-${name}`]),
    });
    const fixture = extraFixtures[request.url] ?? smokeFixtures[request.url];
    if (!fixture) {
      response.writeHead(500).end("Unexpected request");
      return;
    }
    const [status, type, body, location] = fixture;
    const quietPost = [
      "/csp-reports",
      "/__probe/alert",
      "/__probe/voice-move",
      "/__probe/voice-move/session",
    ].includes(request.url);
    const origin = `http://${request.headers.host}`;
    const resolved =
      request.url === "/.well-known/security.txt"
        ? buildSecurityTxt(origin)
        : typeof body === "function"
          ? body(origin)
          : body;
    const result = {
      status,
      body: resolved,
      headers: {
        "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "strict-origin-when-cross-origin",
        "x-frame-options": "DENY",
        ...(type ? { "content-type": `${type}; charset=UTF-8` } : {}),
        ...(type === "text/html" ? { "x-robots-tag": "noindex, nofollow" } : {}),
        ...(request.url === "/up"
          ? { "x-two-origin": "two-web-next", "cache-control": "no-store" }
          : {}),
        ...(quietPost ? { "cache-control": "no-store" } : {}),
        ...(location ? { location } : {}),
        ...(quietPost ? {} : { "set-cookie": "fixture=not-a-session; Path=/" }),
      },
    };
    change(request.url, result, request.headers);
    response.writeHead(result.status, result.headers);
    if (result.body === null) response.flushHeaders();
    else response.end(result.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}
