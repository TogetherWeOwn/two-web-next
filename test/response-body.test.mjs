import { once } from "node:events";
import { createServer } from "node:http";
import { request } from "undici";
import { afterEach, expect, it } from "vitest";
import {
  readResponseBytes,
  readResponseJson,
  readResponseText,
  ResponseTooLargeError,
} from "../lib/response-body.mjs";

let server;
afterEach(() => server?.close());

async function serve(body) {
  server = createServer((_request, response) => response.end(body)).listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}/`;
}

it("reads a fetch or undici body up to the limit and refuses one byte more", async () => {
  const url = await serve('{"name":"é"}');
  const size = Buffer.byteLength('{"name":"é"}');

  expect(await readResponseJson(await fetch(url), size)).toEqual({ name: "é" });
  expect(await readResponseText((await request(url)).body, size)).toBe('{"name":"é"}');
  await expect(readResponseText(await fetch(url), size - 1)).rejects.toThrow(ResponseTooLargeError);
  await expect(readResponseText((await request(url)).body, size - 1)).rejects.toThrow(
    ResponseTooLargeError,
  );
});

it("stops an endless body at 16 MiB when the caller names no limit", async () => {
  let cancelled = false;
  const endless = new ReadableStream({
    pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)),
    cancel: () => {
      cancelled = true;
    },
  });

  await expect(readResponseText({ body: endless })).rejects.toThrow("larger than 16777216 bytes");
  expect(cancelled).toBe(true);
});

it("decodes like Response.text unless the caller asks to reject invalid UTF-8", async () => {
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0xff]);
  const reply = () => new Response(bytes);

  expect(await readResponseText(reply())).toBe(await reply().text());
  await expect(readResponseText(reply(), 5, { fatal: true })).rejects.toThrow(TypeError);
  expect(await readResponseText(new Response(null))).toBe("");
});

it("keeps a body's exact bytes across chunks up to the limit, and cancels one byte more", async () => {
  const chunks = () => [new Uint8Array([0xef, 0xbb, 0xbf]), new Uint8Array([0xff, 0x00])];
  let cancelled = false;
  const body = (extra = []) => {
    const queue = [...chunks(), ...extra];
    return new ReadableStream({
      pull(controller) {
        const chunk = queue.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
      cancel: () => {
        cancelled = true;
      },
    });
  };

  expect([...(await readResponseBytes({ body: body() }, 5))]).toEqual([
    0xef, 0xbb, 0xbf, 0xff, 0x00,
  ]);
  await expect(readResponseBytes({ body: body([new Uint8Array(1)]) }, 5)).rejects.toThrow(
    ResponseTooLargeError,
  );
  expect(cancelled).toBe(true);
  expect((await readResponseBytes(new Response(null))).byteLength).toBe(0);
});
