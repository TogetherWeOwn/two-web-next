import { appendFileSync } from "node:fs";

const stubs = JSON.parse(process.env.FETCH_STUB_JSON ?? "[]");
const calls = new Map();
globalThis.fetch = async (input) => {
  const url = String(input?.url ?? input);
  if (process.env.FETCH_STUB_LOG) appendFileSync(process.env.FETCH_STUB_LOG, `${url}\n`);
  for (const stub of stubs) {
    if (url.includes(stub.match)) {
      const n = (calls.get(stub.match) ?? 0) + 1;
      calls.set(stub.match, n);
      const behavior = Array.isArray(stub.sequence)
        ? stub.sequence[Math.min(n - 1, stub.sequence.length - 1)]
        : stub;
      if (behavior.fail) throw new TypeError("fetch failed");
      const status = behavior.status ?? 200;
      if (behavior.chunks) {
        const encoder = new TextEncoder();
        const chunks = behavior.chunks[Symbol.iterator]();
        const stream = new ReadableStream({
          pull(controller) {
            const { done, value } = chunks.next();
            if (done) controller.close();
            else controller.enqueue(encoder.encode(value));
          },
        });
        return new Response(stream, { status, statusText: behavior.statusText });
      }
      return Response.json(behavior.body ?? {}, { status, headers: behavior.headers });
    }
  }
  throw new Error(`unexpected fetch ${url}`);
};
