import { createRequire } from "node:module";
import { readFile, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildKitApp } from "./kit-fixture-worker.ts";

export async function buildSessionFixture(directory, entryPoint) {
  const output = join(directory, "fixture.mjs");
  await symlink(resolve("node_modules"), join(directory, "node_modules"), "dir");
  const app = await buildKitApp();
  try {
    await build({
      entryPoints: [entryPoint],
      outfile: output,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      define: { "import.meta.url": JSON.stringify(pathToFileURL(resolve(entryPoint)).href) },
      alias: {
        "cloudflare:workers": resolve("test/helpers/cloudflare-workers.ts"),
        "#session-server": app.path,
      },
      plugins: [
        {
          name: "session-fixture",
          setup(plugin) {
            plugin.onResolve(
              { filter: /\/helpers\/profiles-app$|\/src\/(profiles\/kit|kit-access-sink)\.ts$/ },
              () => ({
                path: resolve("ci/fixtures/session-pages.mjs"),
              }),
            );
          },
        },
      ],
    });
    return await import(pathToFileURL(output).href);
  } finally {
    app.cleanup();
  }
}

// The server-only Kit bundle omits Vite's layout and component stylesheets.
// Include them with the linked styles.css so axe sees the actual profile theme.
export async function sessionStyles() {
  const webRequire = createRequire(resolve("web/package.json"));
  const source = resolve("web/src");
  const { compile } = webRequire("@tailwindcss/node");
  const imports = ["app.css", "lib/facts.css", "lib/profile.css", "routes/home.css"];
  const theme = await compile(imports.map((path) => `@import "./${path}";`).join("\n"), {
    base: source,
    onDependency() {},
  });
  const sheets = [theme.build([])];
  for (const component of ["routes/+page.svelte", "lib/ProfileView.svelte"]) {
    const filename = join(source, component);
    const { css } = webRequire("svelte/compiler").compile(await readFile(filename, "utf8"), {
      filename,
      generate: "server",
      dev: false,
    });
    if (css) sheets.push(css.code);
  }
  sheets.push(await readFile(resolve("public/styles.css"), "utf8"));
  return sheets.join("\n");
}

const assets = [
  [/^\/islands\/[a-z-]+\.js$/, "text/javascript"],
  [/^\/[a-z.-]+\.css$/, "text/css"],
  [/^\/fonts\/[a-z0-9-]+\.woff2$/, "font/woff2"],
  [/^\/logo\.svg$/, "image/svg+xml"],
];
export async function sessionAsset(path, styles) {
  // The member SSR fixture emits root URLs. The Kit Worker emits /_app/ URLs.
  const sheet = /^\/(?:_app\/)?(ember-(?:shell|controls|recovery)|admin|events)\.css$/.exec(path);
  if (sheet || path === "/vendor/design-kit/tokens.css") {
    const file = sheet
      ? resolve("web/src/lib", sheet[1] + ".css")
      : resolve("vendor/design-kit/tokens.css");
    return { body: await readFile(file), contentType: "text/css" };
  }
  const asset = assets.find(([pattern]) => pattern.test(path));
  if (!asset) return null;
  const body = path === "/styles.css" ? styles : await readFile(resolve("public", path.slice(1)));
  return { body, contentType: asset[1] };
}

export async function serveSessionAsset(path, response, styles) {
  const asset = await sessionAsset(path, styles);
  if (!asset) return false;
  response.writeHead(200, { "content-type": asset.contentType });
  response.end(asset.body);
  return true;
}
