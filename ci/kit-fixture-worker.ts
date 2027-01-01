import { workerNodeBuiltins } from "./worker-node-builtins.mjs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { build, type Plugin } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const web = join(root, "web");
const kit = join(web, "node_modules/@sveltejs/kit/src");
type Compile = (source: string, options: Record<string, unknown>) => { js: { code: string } };
const webRequire = createRequire(join(web, "package.json"));
const { compile, compileModule } = webRequire("svelte/compiler") as {
  compile: Compile;
  compileModule: Compile;
};

interface ManifestNode {
  component?: string;
  universal?: string;
  server?: string;
}
interface ManifestRoute {
  id: string;
  pattern: RegExp;
  params: unknown[];
  page: unknown;
  endpoint: { file: string } | null;
}

const defines = {
  __SVELTEKIT_ADAPTER_NAME__: '"cloudflare"',
  __SVELTEKIT_APP_DIR__: '"_app"',
  __SVELTEKIT_APP_VERSION__: '"test"',
  __SVELTEKIT_APP_VERSION_CHECKS_ENABLED__: "true",
  __SVELTEKIT_APP_VERSION_FILE__: '"_app/version.json"',
  __SVELTEKIT_APP_VERSION_POLL_INTERVAL__: "0",
  __SVELTEKIT_CLIENT_ROUTING__: "true",
  __SVELTEKIT_CSRF_CHECK_ORIGIN__: "false",
  __SVELTEKIT_DEV__: "false",
  __SVELTEKIT_EMBEDDED__: "false",
  __SVELTEKIT_FORK_PRELOADS__: "false",
  __SVELTEKIT_GLOBAL_NAME__: '"__sveltekit_test"',
  __SVELTEKIT_HASH_ROUTING__: "false",
  __SVELTEKIT_LINK_HEADER_PRELOAD__: "false",
  __SVELTEKIT_PATHS_ASSETS__: '""',
  __SVELTEKIT_PATHS_BASE__: '""',
  __SVELTEKIT_PATHS_ORIGIN__: "undefined",
  __SVELTEKIT_PATHS_RELATIVE__: "false",
  __SVELTEKIT_SERVER_TRACING_ENABLED__: "false",
  __SVELTEKIT_SERVICE_WORKER__: "false",
  __SVELTEKIT_SUPPORTS_ASYNC__: "false",
  __SVELTEKIT_TRACK__: "undefined",
};

async function generated() {
  const { validate_config, process_config } = (await import(
    new URL("../web/node_modules/@sveltejs/kit/src/core/config/index.js", import.meta.url).href
  )) as {
    validate_config: (config: unknown) => unknown;
    process_config: (config: unknown, cwd: string) => { extensions: string[] };
  };
  const { default: createManifest } = (await import(
    new URL(
      "../web/node_modules/@sveltejs/kit/src/core/sync/create_manifest_data/index.js",
      import.meta.url,
    ).href
  )) as {
    default: (
      config: unknown,
      root: string,
    ) => { nodes: ManifestNode[]; routes: ManifestRoute[]; params?: string };
  };
  const config = process_config(validate_config({ csrf: { trustedOrigins: ["*"] } }), web);
  const data = createManifest(config, web);
  // Keep filenames and route data out of JS source. Only numeric slots become import specifiers.
  const files: string[] = [];
  const slot = (file?: string) => (file ? files.push(resolve(web, file)) - 1 : null);
  const metadata = {
    params: slot(data.params),
    nodes: data.nodes.map(({ component, universal, server }) => ({
      component: slot(component),
      universal: slot(universal),
      server: slot(server),
      universal_id: universal,
      server_id: server,
    })),
    routes: data.routes
      .filter((route) => route.page || route.endpoint)
      .map(({ id, pattern, params, page, endpoint }) => ({
        id,
        pattern: pattern.source,
        flags: pattern.flags,
        params,
        page,
        endpoint: slot(endpoint?.file),
        endpoint_id: endpoint?.file,
      })),
  };
  const loaders = files.map((_, index) => `() => import("kit-fixture:${index}")`);
  const modules: Record<string, string> = {
    "routes.json": JSON.stringify(metadata),
    "server.js": `
      import template from "./src/app.html";
      export const options = {
        app_template_contains_nonce: false,
        csp: { mode: "auto", directives: {}, reportOnly: {} },
        csrf_trusted_origins: ["*"],
        service_worker_options: null,
        templates: {
          app: ({ head, body }) => template
            .replace("%sveltekit.head%", () => head).replace("%sveltekit.body%", () => body),
          error: ({ status, message }) => status + " " + message,
        },
      };
      export const get_hooks = async () => ({
        ...await import("./src/hooks.server.ts"),
        ...await import("./src/hooks.ts"),
      });`,
    "env/config.js":
      "export const variables = {}, dynamic_private_env = {}, explicit_public_env = {}, rendered_env = {}; export function set_env() {}",
    "app-manifest.js": "export const immutable = [], prerendered = [], assets = [], routes = [];",
    "manifest.js": `
      import data from "<sveltekit:generated>/routes.json";
      const loaders = [${loaders.join(",\n")}];
      export const manifest = {
        app_dir: "_app", app_path: "_app", assets: new Set(), mime_types: {},
        client: { start: "_app/start.js", app: "_app/app.js", imports: [], stylesheets: [], fonts: [], uses_env_dynamic_public: false },
        server_assets: {}, prerendered_routes: new Set(), remotes: {},
        matchers: async () => data.params === null ? {} : (await loaders[data.params]()).params,
        nodes: data.nodes.map((node, index) => async () => {
          const component = loaders[node.component];
          return {
            index, imports: [], stylesheets: [], fonts: [],
            universal_id: node.universal_id, server_id: node.server_id,
            component: component && (async () => (await component()).default),
            universal: await loaders[node.universal]?.(), server: await loaders[node.server]?.(),
          };
        }),
        routes: data.routes.map(({ pattern, flags, endpoint, ...route }) => ({
          ...route, pattern: new RegExp(pattern, flags), endpoint: loaders[endpoint] ?? null,
        })),
      };`,
  };
  return { modules, files };
}

const kitPlugin = ({ modules, files }: Awaited<ReturnType<typeof generated>>): Plugin => ({
  name: "kit-app",
  setup(plugin) {
    plugin.onResolve({ filter: /^kit-fixture:\d+$/ }, ({ path }) => ({
      path: files[Number(path.slice("kit-fixture:".length))]!,
    }));
    plugin.onResolve({ filter: /^<sveltekit:generated>\// }, ({ path }) => ({
      path: path.slice("<sveltekit:generated>/".length),
      namespace: "kit-generated",
    }));
    plugin.onLoad({ filter: /.*/, namespace: "kit-generated" }, ({ path }) => ({
      contents: modules[path] ?? "",
      loader: path.endsWith(".json") ? "json" : "js",
      resolveDir: web,
    }));
    plugin.onResolve({ filter: /^\$app\// }, ({ path }) => ({
      path: path.startsWith("$app/paths/internal/")
        ? join(kit, "runtime/app", `${path.slice("$app/".length)}.js`)
        : join(kit, "runtime/app", path.slice("$app/".length), "index.js"),
    }));
    plugin.onResolve({ filter: /\?url/ }, ({ path }) => ({
      path: path.replace(/^.*\//, "/_app/").replace(/\?.*$/, ""),
      namespace: "asset-url",
    }));
    plugin.onLoad({ filter: /.*/, namespace: "asset-url" }, ({ path }) => ({
      contents: path,
      loader: "text",
    }));
    plugin.onResolve({ filter: /^cloudflare:/ }, ({ path }) => ({ path, external: true }));
    plugin.onResolve({ filter: /.*/ }, async ({ path, pluginData, ...args }) => {
      if (pluginData === "resolved" || args.kind === "entry-point") return;
      const found = await plugin.resolve(path, { ...args, pluginData: "resolved" });
      if (found.errors.length || found.external || found.namespace !== "file") return found;
      const inWeb = found.path.startsWith(web + sep);
      return inWeb ? found : { path: found.path, external: true };
    });
    plugin.onLoad({ filter: /\.svelte(\.js)?$/ }, ({ path }) => ({
      contents: (path.endsWith(".js") ? compileModule : compile)(readFileSync(path, "utf8"), {
        generate: "server",
        dev: false,
        filename: path,
      }).js.code,
      loader: "js",
      resolveDir: dirname(path),
    }));
  },
});

/** Bundles the SvelteKit server for a test run. The site's `src/` modules stay outside. */
export async function buildKitApp(): Promise<{ path: string; cleanup: () => void }> {
  const scratch = mkdtempSync(join(tmpdir(), "kit-app-"));
  const cleanup = () => rmSync(scratch, { recursive: true, force: true });
  try {
    const entry = join(scratch, "app.mjs");
    writeFileSync(
      entry,
      `import { create_server } from "#kit-server";
       import { manifest } from "<sveltekit:generated>/manifest.js";
       export { manifest };
       export const server = create_server(manifest);`,
    );
    const outdir = join(scratch, "out");
    await build({
      entryPoints: [entry],
      bundle: true,
      splitting: true,
      platform: "node",
      format: "esm",
      outdir,
      define: defines,
      conditions: ["production"],
      loader: { ".html": "text", ".css": "empty", ".ttf": "binary" },
      logLevel: "error",
      absWorkingDir: web,
      nodePaths: [join(web, "node_modules"), join(root, "node_modules")],
      alias: { "#lib": join(web, "src/lib/"), "#kit-server": join(kit, "runtime/server/index.js") },
      plugins: [kitPlugin(await generated())],
    });
    return { path: join(outdir, "app.js"), cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Bundle the installed Cloudflare adapter against the Kit server for a local fixture. */
export async function buildFixtureWorker(
  entryPoint: string,
  appPath?: string,
  localCapture = false,
  plugins: Plugin[] = [],
) {
  const app = appPath ? undefined : await buildKitApp();
  try {
    const adapter = resolve("web/node_modules/@sveltejs/adapter-cloudflare/files/worker.js");
    const bundle = await build({
      entryPoints: [entryPoint],
      alias: { SERVER: appPath ?? app!.path },
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      conditions: ["workerd", "worker", "browser"],
      external: ["node:*", "cloudflare:*"],
      plugins: [
        workerNodeBuiltins,
        ...plugins,
        {
          name: "kit-worker-test",
          setup(plugin) {
            plugin.onResolve({ filter: /\.svelte-kit\/cloudflare\/_worker\.js$/ }, () => ({
              path: adapter,
            }));
            plugin.onLoad({ filter: /adapter-cloudflare\/files\/worker\.js$/ }, () => ({
              contents: readFileSync(adapter, "utf8")
                .replace("BASE_PATH", '""')
                .replaceAll("APP_PATH", '"_app"')
                .replace("MANIFEST_ASSETS", "new Set()")
                .replace("PRERENDERED", "new Set()")
                .replaceAll("ASSETS_BINDING", "ASSETS"),
            }));
          },
        },
      ],
      ...(localCapture && { define: { __TWO_LOCAL_CAPTURE__: "true" } }),
    });
    return bundle.outputFiles[0]!.text;
  } finally {
    app?.cleanup();
  }
}
