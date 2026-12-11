// route-inventory: GET /hotzones
// route-inventory: GET /hotzones/:signal
// route-inventory: GET /leaderboards/members
// Filter refusals carry the support reference: a bad Hotzones season (400),
// an unknown signal (404) and a rejected member-board filter (400) show the
// same validated id as the response x-request-id and the http.request line.
// Each case runs the hook's own chain: observeHttpRequest around
// dispatchHookRequest, the Kit layout load, then an SSR render of the real
// boundary. The unknown signal is refused by the dispatcher itself. The
// member-read gate is pinned elsewhere, so its manifest entry is public here.
// Hermetic: no database, no network.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KIT_HOTZONE_SIGNAL_ROUTE } from "../src/hotzones/kit-signal-route";
import { observeHttpRequest } from "../src/http/request-observation";
import { dispatchHookRequest, type HookEventLike } from "../src/route-ownership";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const webRequire = createRequire(join(root, "web/package.json"));
const { compile } = webRequire("svelte/compiler") as {
  compile: (source: string, options: Record<string, unknown>) => { js: { code: string } };
};
const APP_URL = "https://next.example.test";
const RAY = "0123456789abcdef-LHR";
const CANARY = "zq<script>x</script>";
type Render = (boundary: string, status: number, message: string, data: unknown) => string;
let renderBoundary: Render;
let layoutLoad: (input: { locals: unknown }) => unknown;

beforeAll(async () => {
  const scratch = mkdtempSync(join(tmpdir(), "kit-filter-error-reference-"));
  try {
    const entry = join(scratch, "entry.mjs");
    const imports = ["hotzones", "leaderboards/members"]
      .map(
        (p, i) =>
          `import B${i} from ${JSON.stringify(join(root, `web/src/routes/${p}/+error.svelte`))};`,
      )
      .join("\n");
    writeFileSync(
      entry,
      `import { render } from "svelte/server";\n${imports}
export { load as layoutLoad } from ${JSON.stringify(join(root, "web/src/routes/+layout.server.ts"))};
export function renderBoundary(boundary, status, message, data) {
  globalThis.__filterErrorPage = { status, error: { message }, data };
  return render(boundary === "hotzones" ? B0 : B1).body;
}`,
    );
    const outfile = join(scratch, "bundle.mjs");
    await build({
      entryPoints: [entry],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile,
      logLevel: "warning",
      tsconfigRaw: { compilerOptions: {} },
      absWorkingDir: root,
      nodePaths: [join(root, "web/node_modules"), join(root, "node_modules")],
      alias: { "#lib": join(root, "web/src/lib/") },
      plugins: [
        {
          name: "filter-error-svelte-ssr",
          setup(plugin) {
            plugin.onResolve({ filter: /^\$app\/state$/ }, () => ({ path: "s", namespace: "st" }));
            plugin.onLoad({ filter: /.*/, namespace: "st" }, () => ({
              contents:
                "export const page = { get status() { return globalThis.__filterErrorPage.status; }, get error() { return globalThis.__filterErrorPage.error; }, get data() { return globalThis.__filterErrorPage.data; } };",
              loader: "js",
            }));
            plugin.onLoad({ filter: /\.svelte$/ }, (args) => {
              const { js } = compile(readFileSync(args.path, "utf8"), {
                generate: "server",
                dev: false,
                filename: args.path,
              });
              return { contents: js.code, loader: "js", resolveDir: dirname(args.path) };
            });
          },
        },
      ],
    });
    ({ renderBoundary, layoutLoad } = await import(pathToFileURL(outfile).href));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function loggedRequestIds(): string[] {
  return vi
    .mocked(console.log)
    .mock.calls.map((call) => String(call[0]))
    .filter((line) => line.includes('"http.request"'))
    .map((line) => (JSON.parse(line) as { request_id: string }).request_id);
}

/** One request through the hook chain; `kit` renders the boundary from layout data. */
async function serve(path: string, routeId: string, kit: { boundary: string; message: string }) {
  const request = new Request(`${APP_URL}${path}`, {
    headers: { host: "next.example.test", "cf-ray": RAY, accept: "text/html" },
  });
  const event: HookEventLike = {
    request,
    url: new URL(request.url),
    isDataRequest: false,
    route: { id: routeId },
  };
  const res = await observeHttpRequest(request, undefined, () =>
    dispatchHookRequest(event, {
      appUrl: APP_URL,
      manifest: [
        KIT_HOTZONE_SIGNAL_ROUTE,
        { method: "GET", path: routeId, enabled: true, reads: "public" },
      ],
      honoFetch: async () => new Response("must not hono", { status: 500 }),
      resolve: async (rendered: HookEventLike) => {
        const data = layoutLoad({ locals: rendered.locals });
        const body = renderBoundary(kit.boundary, 400, kit.message, data);
        return new Response(body, {
          status: 400,
          headers: { "content-type": "text/html", "cache-control": "private, no-store" },
        });
      },
    }),
  );
  return { res, body: await res.text() };
}

function expectCorrelated(res: Response, body: string) {
  const header = res.headers.get("x-request-id");
  expect(header).toBe(RAY);
  expect(loggedRequestIds()).toEqual([header]);
  expect(body).toContain(`<code data-testid="error-support-reference">${header}</code>`);
  expect(body).not.toContain("zq");
  expect(body).not.toContain("undefined");
  expect(res.headers.get("cache-control")).toMatch(/no-store/);
}

describe("filter refusals render the served support reference", () => {
  it("bad Hotzones season (400) keeps its season copy and signal recovery", async () => {
    const { res, body } = await serve(
      `/hotzones?season=${encodeURIComponent(CANARY)}`,
      "/hotzones",
      {
        boundary: "hotzones",
        message: CANARY,
      },
    );
    expect(res.status).toBe(400);
    expectCorrelated(res, body);
    expect(body).toContain("That season did not match.");
    expect(body).toContain('href="/hotzones/joins"');
    expect(body).toContain('data-testid="error-hotzones"');
  });

  it("unknown signal (404) is refused by the dispatcher with the same reference", async () => {
    const { res, body } = await serve(
      `/hotzones/${encodeURIComponent(CANARY)}`,
      "/hotzones/[signal]",
      {
        boundary: "hotzones",
        message: "must not render",
      },
    );
    expect(res.status).toBe(404);
    expectCorrelated(res, body);
    expect(body).toContain("Unknown hot zone signal.");
    expect(body).toContain('href="/hotzones/games"');
    expect(body).not.toContain("must not render");
  });

  it("rejected member-board filter (400) keeps its parse message and board recovery", async () => {
    const { res, body } = await serve(
      `/leaderboards/members?scope=${encodeURIComponent(CANARY)}`,
      "/leaderboards/members",
      { boundary: "members", message: "Unknown scope" },
    );
    expect(res.status).toBe(400);
    expectCorrelated(res, body);
    expect(body).toContain("Unknown scope. Show the board without filters");
    expect(body).toContain('data-testid="error-board"');
    expect(body).toContain('data-testid="error-home"');
  });

  it("renders no reference block when the layout admits no valid id", () => {
    for (const boundary of ["hotzones", "members"]) {
      for (const locals of [{}, { requestId: CANARY }]) {
        const body = renderBoundary(boundary, 400, "Unknown season", layoutLoad({ locals }));
        expect(body).not.toContain("error-support-reference");
        expect(body).not.toContain("undefined");
      }
    }
  });
});
