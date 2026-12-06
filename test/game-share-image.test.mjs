import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { decodePNGFromStream } from "pureimage";
import { expect, it, vi } from "vitest";

it("renders distinct 1200×630 PNGs and reuses raster and encode work while titles are resident", async () => {
  // Root Vitest does not generate Kit's `$app/tsconfig`.
  const renderer = new URL("../web/src/lib/server/game-share-image.ts", import.meta.url);
  const resolveDir = fileURLToPath(new URL(".", import.meta.url));
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { renderGameShareImage } from ${JSON.stringify(fileURLToPath(renderer))};
        export { rasterCalls, encodeCalls } from "pureimage";
      `,
      resolveDir,
    },
    platform: "node",
    format: "esm",
    bundle: true,
    tsconfigRaw: { compilerOptions: {} },
    banner: {
      js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(renderer.href)});`,
    },
    plugins: [
      {
        name: "count-game-share-raster-and-encode",
        setup(plugin) {
          const namespace = "counted-pureimage";
          plugin.onResolve({ filter: /^pureimage$/ }, (args) => {
            if (args.namespace !== namespace) return { path: args.path, namespace };
          });
          plugin.onLoad({ filter: /.*/, namespace }, () => ({
            contents: `
              export * from "pureimage";
              import * as rasterizer from "pureimage";
              export let rasterCalls = 0;
              export let encodeCalls = 0;
              export function make(...args) {
                rasterCalls += 1;
                return rasterizer.make(...args);
              }
              export function encodePNGToStream(...args) {
                encodeCalls += 1;
                return rasterizer.encodePNGToStream(...args);
              }
            `,
            resolveDir,
          }));
        },
      },
    ],
    write: false,
  });
  const bundled = Buffer.from(outputFiles[0].text).toString("base64");
  const fixture = await import(`data:text/javascript;base64,${bundled}`);

  const origin = "https://example.test";
  const fetch = vi.fn(async (url) => {
    expect(url.origin).toBe(origin);
    const file = new URL(`../public${url.pathname}`, import.meta.url);
    return new Response(new Uint8Array(await readFile(file)));
  });
  const font = new URL("../web/src/lib/server/mona-sans-semibold.ttf", import.meta.url);
  const loadFont = vi.fn(async () => new Uint8Array(await readFile(font)).buffer);
  const render = (title) => fixture.renderGameShareImage(title, { fetch }, origin, loadFont);
  const firstTitle = "Héldivers & Friends";
  const secondTitle = "100% Orange Juice";
  const first = await render(firstTitle);
  for (let preview = 0; preview < 3; preview += 1) {
    expect(await render(firstTitle)).toEqual(first);
  }
  (await render(firstTitle)).fill(0);
  expect(await render(firstTitle)).toEqual(first);
  expect(fixture.rasterCalls).toBe(1);
  expect(fixture.encodeCalls).toBe(1);

  const second = await render(secondTitle);
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([`${origin}/icons/icon-192.png`]);
  expect(loadFont).toHaveBeenCalledOnce();
  const images = await Promise.all(
    [first, second].map((png) => decodePNGFromStream(Readable.from([Buffer.from(png)]))),
  );
  for (const image of images) {
    expect(image).toMatchObject({ width: 1200, height: 630 });
  }
  const titlePixels = ({ data, width }) => {
    const rows = [];
    for (let y = 280; y < 540; y += 1) {
      const start = (y * width + 80) * 4;
      rows.push(data.subarray(start, start + 1040 * 4));
    }
    return Buffer.concat(rows);
  };
  expect(titlePixels(images[0]).equals(titlePixels(images[1]))).toBe(false);

  for (let index = 0; index < 14; index += 1) await render(`Catalog game ${index}`);
  expect(await render(firstTitle)).toEqual(first);
  await render("Another catalog game");
  expect(await render(firstTitle)).toEqual(first);
  expect(fixture.rasterCalls).toBe(17);
  expect(fixture.encodeCalls).toBe(17);

  expect(await render(secondTitle)).toEqual(second);
  expect(await render(secondTitle)).toEqual(second);
  expect(fixture.rasterCalls).toBe(18);
  expect(fixture.encodeCalls).toBe(18);

  (await render("Mutated preview")).fill(0);
  expect((await render("Mutated preview"))[0]).toBe(0x89);
  expect(fixture.rasterCalls).toBe(19);
}, 120_000); // 19 real rasters plus encodes, run under coverage on a loaded shard.
