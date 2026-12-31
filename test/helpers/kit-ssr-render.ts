import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, type Plugin } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const webRequire = createRequire(join(root, "web/package.json"));
const { compile } = webRequire("svelte/compiler") as {
  compile: (source: string, options: Record<string, unknown>) => { js: { code: string } };
};

function svelteCompiler(
  generate: "server" | "client",
  options: { css?: "injected"; sources?: ReadonlyMap<string, string> } = {},
): Plugin {
  return {
    name: `kit-render-svelte-${generate}`,
    setup(plugin) {
      plugin.onLoad({ filter: /\.svelte$/ }, (args) => {
        const source = options.sources?.get(args.path) ?? readFileSync(args.path, "utf8");
        const { js } = compile(source, {
          generate,
          dev: false,
          filename: args.path,
          css: options.css,
        });
        return { contents: js.code, loader: "js", resolveDir: dirname(args.path) };
      });
    },
  };
}

/** Every file a component's browser code imports, apart from Svelte itself. */
export async function svelteClientImports(componentPath: string): Promise<string[]> {
  const { metafile } = await build({
    entryPoints: [resolve(root, componentPath)],
    bundle: true,
    write: false,
    metafile: true,
    platform: "browser",
    format: "esm",
    outdir: "client",
    loader: { ".css": "empty" },
    logLevel: "warning",
    absWorkingDir: root,
    nodePaths: [join(root, "web/node_modules"), join(root, "node_modules")],
    alias: { "#lib": join(root, "web/src/lib/") },
    external: ["svelte", "svelte/*", "$app/*", "node:*"],
    plugins: [svelteCompiler("client")],
  });
  return Object.keys(metafile.inputs);
}

export async function svelteServerBundle(
  entry: string,
  outfile: string,
  options: { css?: "injected"; sources?: ReadonlyMap<string, string> } = {},
): Promise<void> {
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    loader: { ".css": "file" },
    logLevel: "warning",
    logOverride: { "ignored-bare-import": "silent" },
    absWorkingDir: root,
    nodePaths: [join(root, "web/node_modules"), join(root, "node_modules")],
    alias: { "#lib": join(root, "web/src/lib/") },
    plugins: [svelteCompiler("server", options)],
  });
}

export type RenderPage = (data: Record<string, unknown>, props?: Record<string, unknown>) => string;

export async function createKitSsrRenderer(
  componentPath: string,
  options: { source?: string; css?: "injected" } = {},
): Promise<{
  renderPage: RenderPage;
  cleanup: () => void;
}> {
  const component = resolve(root, componentPath);
  const scratch = mkdtempSync(join(tmpdir(), "kit-ssr-render-"));
  const cleanup = () => rmSync(scratch, { recursive: true, force: true });
  try {
    const entry = join(scratch, "entry.mjs");
    writeFileSync(
      entry,
      `
import { render } from "svelte/server";
import Page from ${JSON.stringify(component)};
export function renderPage(data, props) {
  const { head, body } = render(Page, { props: { ...props, data } });
  return "<head>" + head + "</head><body>" + body + "</body>";
}
`,
    );
    const outfile = join(scratch, "bundle.mjs");
    await svelteServerBundle(entry, outfile, {
      css: options.css,
      sources: options.source === undefined ? undefined : new Map([[component, options.source]]),
    });
    const mod = (await import(pathToFileURL(outfile).href)) as unknown as {
      renderPage: RenderPage;
    };
    return { renderPage: mod.renderPage, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
