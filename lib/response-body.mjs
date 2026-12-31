// The largest real reply is a page of 100 GitHub workflow runs, about 2 MB.
const MAX_BYTES = 16 * 1024 * 1024;

export class ResponseTooLargeError extends Error {}

/**
 * Reads binary data through EOF, canceling the stream if it exceeds `maxBytes`.
 * @param {Pick<Response, "body">} response
 * @param {number} maxBytes
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function readResponseBytes(response, maxBytes) {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes)
        throw new ResponseTooLargeError(`Response is larger than ${maxBytes} bytes`);
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Reads a body as UTF-8 text and cancels the stream once it passes `maxBytes`.
 * `fatal` rejects invalid UTF-8 instead of replacing it.
 *
 * @param {Pick<Response, "body">} response a fetch response, or the body of an undici `request`
 * @param {number} [maxBytes]
 * @param {{ fatal?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function readResponseText(response, maxBytes = MAX_BYTES, { fatal = false } = {}) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal, ignoreBOM: false });
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes)
        throw new ResponseTooLargeError(`Response is larger than ${maxBytes} bytes`);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * @param {Pick<Response, "body">} response
 * @param {number} [maxBytes]
 * @param {{ fatal?: boolean }} [options]
 * @returns {Promise<unknown>}
 */
export async function readResponseJson(response, maxBytes, options) {
  return JSON.parse(await readResponseText(response, maxBytes, options));
}
