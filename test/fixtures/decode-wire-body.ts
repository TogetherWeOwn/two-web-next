import { gunzipSync } from "node:zlib";

export function decodeWireBody(chunks: Buffer[], headers: [string, string][]): Buffer | null {
  const payload = chunks.length ? Buffer.concat(chunks) : null;
  const encoding = headers.find(([name]) => name.toLowerCase() === "content-encoding")?.[1];
  return payload && encoding?.toLowerCase() === "gzip" ? gunzipSync(payload) : payload;
}
