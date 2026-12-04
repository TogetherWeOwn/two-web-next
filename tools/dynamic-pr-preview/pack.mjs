import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

const TYPES = new Map([
  [".avif", "image/avif"],
  [".css", "text/css; charset=utf-8"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".txt", "text/plain; charset=utf-8"],
  [".webp", "image/webp"],
  [".woff2", "font/woff2"],
  [".xml", "application/xml"],
]);

async function* files(root, prefix = "") {
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
  for (const entry of entries) {
    const name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) yield* files(root, `${name}/`);
    else if (entry.isFile()) yield name;
    else throw new Error(`Unexpected file type in preview build: ${name}`);
  }
}

const [modulesDir, assetsDir, outDir] = process.argv.slice(2);
const modules = Object.create(null);
for await (const name of files(modulesDir)) {
  const path = join(modulesDir, name);
  if (name.endsWith(".wasm")) {
    modules[name] = { wasm: (await readFile(path)).toString("base64") };
  } else if (name.endsWith(".js") || name.endsWith(".mjs")) {
    modules[name] = { js: await readFile(path, "utf8") };
  } else if (!name.endsWith(".map") && name !== "README.md") {
    throw new Error(`Unsupported Worker module type: ${name}`);
  }
}
if (!modules["_worker.js"]) throw new Error("Missing Wrangler entry _worker.js");

const assets = Object.create(null);
const data = [];
let offset = 0;
for await (const name of files(assetsDir)) {
  const type = TYPES.get(extname(name));
  if (!type || name === "_worker.js") continue;
  const bytes = await readFile(join(assetsDir, name));
  if (bytes.length === 0) continue;
  assets[`/${name.split("/").map(encodeURIComponent).join("/")}`] = {
    offset,
    length: bytes.length,
    type,
  };
  data.push(bytes);
  offset += bytes.length;
}

await mkdir(outDir, { recursive: true });
await Promise.all([
  writeFile(join(outDir, "bundle.json"), JSON.stringify(modules)),
  writeFile(join(outDir, "assets.json"), JSON.stringify(assets)),
  writeFile(join(outDir, "assets.bin"), Buffer.concat(data, offset)),
]);
