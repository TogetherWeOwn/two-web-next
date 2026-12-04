import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { decodePNGFromStream } from "pureimage";
import { expect, it, vi } from "vitest";

it("renders different 1200×630 PNGs from catalog titles using only brand assets", async () => {
  // Root Vitest does not generate Kit's `$app/tsconfig`.
  const renderer = new URL("../web/src/lib/server/game-share-image.ts", import.meta.url);
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(renderer)],
    platform: "node",
    format: "esm",
    bundle: true,
    tsconfigRaw: { compilerOptions: {} },
    banner: {
      js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(renderer.href)});`,
    },
    write: false,
  });
  const bundled = Buffer.from(outputFiles[0].text).toString("base64");
  const { renderGameShareImage } = await import(`data:text/javascript;base64,${bundled}`);

  const origin = "https://example.test";
  const fetch = vi.fn(async (url) => {
    expect(url.origin).toBe(origin);
    const file = new URL(`../public${url.pathname}`, import.meta.url);
    return new Response(new Uint8Array(await readFile(file)));
  });
  const font = new URL("../web/src/lib/server/mona-sans-semibold.ttf", import.meta.url);
  const loadFont = vi.fn(async () => new Uint8Array(await readFile(font)).buffer);
  const first = await renderGameShareImage("Héldivers & Friends", { fetch }, origin, loadFont);
  const second = await renderGameShareImage("100% Orange Juice", { fetch }, origin, loadFont);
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
});
