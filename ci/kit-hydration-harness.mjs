import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const requireWeb = createRequire(new URL("../web/package.json", import.meta.url));
const { compile } = requireWeb("svelte/compiler");

// Compile a trusted Svelte fixture without starting a server. The client bundle
// hydrates the server-rendered body inside #fixture.
export async function compileKitFixture({ fixture, props, ssrOnly = false }) {
  let css = "";
  async function bundle(generate, contents) {
    const result = await build({
      stdin: { contents, resolveDir: root, loader: "js" },
      bundle: true,
      write: false,
      format: generate === "server" ? "esm" : "iife",
      platform: generate === "server" ? "node" : "browser",
      conditions: generate === "client" ? ["browser"] : [],
      nodePaths: [join(root, "web/node_modules"), join(root, "node_modules")],
      alias: { "#lib": join(root, "web/src/lib") },
      plugins: [
        {
          name: `fixture-${generate}`,
          setup(plugin) {
            plugin.onLoad({ filter: /\.svelte$/ }, ({ path }) => {
              const result = compile(readFileSync(path, "utf8"), { generate, filename: path });
              if (ssrOnly || generate === "client") css += `${result.css?.code ?? ""}\n`;
              return { contents: result.js.code, loader: "js", resolveDir: dirname(path) };
            });
          },
        },
      ],
    });
    return result.outputFiles[0].text;
  }
  const modulePath = JSON.stringify(fixture);
  const ssr = await bundle(
    "server",
    `import { render } from 'svelte/server'; import Fixture from ${modulePath}; export const renderFixture = (props) => render(Fixture, { props });`,
  );
  const { renderFixture } = await import(
    `data:text/javascript;base64,${Buffer.from(ssr).toString("base64")}`
  );
  if (ssrOnly) return { renderFixture, css };
  // Hydrate from the same JSON projection rendered by SSR.
  const fixtureProps = JSON.stringify(props ?? {});
  const { body, head } = renderFixture(JSON.parse(fixtureProps));
  const js = await bundle(
    "client",
    `import { hydrate } from 'svelte'; import Fixture from ${modulePath}; hydrate(Fixture, { target: document.getElementById('fixture'), props: JSON.parse(${JSON.stringify(fixtureProps)}), recover: false }); document.documentElement.dataset.hydrated = 'true';`,
  );
  return { body, head, css, js };
}

// The caller owns the returned server and must close it, including on assertion failures.
export async function serveKitFixture({ fixture, styles = "", bodyClass = "", routes = {} }) {
  const { body, head, css, js } = await compileKitFixture({ fixture });
  return listenOnLoopback((request, response) => {
    if (request.url === "/style.css") {
      response.writeHead(200, { "content-type": "text/css" }).end(styles + css);
    } else if (request.url === "/fixture.js") {
      response.writeHead(200, { "content-type": "text/javascript" }).end(js);
    } else if (Object.hasOwn(routes, request.url)) {
      routes[request.url](request, response);
    } else if (request.url === "/") {
      response
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(
          `<!doctype html><html><head><meta charset="utf-8">${head}<link rel="stylesheet" href="/style.css"></head><body class="${bodyClass}"><div id="fixture">${body}</div><script src="/fixture.js"></script></body></html>`,
        );
    } else {
      response.writeHead(404).end();
    }
  });
}

export async function listenOnLoopback(handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
