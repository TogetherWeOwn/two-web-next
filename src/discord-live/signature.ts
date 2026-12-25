import { sha256Hex } from "../bot/signer";
import { limitRequestBody } from "../http/body-limit";
import { FEED_PATH } from "./feed";

const SKEW_SECONDS = 60;
const HMAC = { name: "HMAC", hash: "SHA-256" };

type Verified = { status: 200; bytes: ArrayBuffer } | { status: 400 | 401 | 413 };

/** Prove that the bot sent these bytes to this route within the last minute. */
export async function verifyFeed(
  request: Request,
  key: { keyId: string; secret: string },
): Promise<Verified> {
  const timestamp = request.headers.get("X-TWO-Timestamp") ?? "";
  const nonce = request.headers.get("X-TWO-Nonce") ?? "";
  const mac = /^sha256=([a-f0-9]{64})$/.exec(request.headers.get("X-TWO-Signature") ?? "");
  if (
    request.headers.get("X-TWO-Key-Id") !== key.keyId ||
    !mac ||
    !/^[1-9]\d{0,14}$/.test(timestamp) ||
    !/^[a-f0-9]{32}$/.test(nonce) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > SKEW_SECONDS
  )
    return { status: 401 };
  const limited = await limitRequestBody(request, "discordLive");
  if (!limited.ok) return { status: limited.status };
  const bytes = await limited.request.arrayBuffer();
  const utf8 = new TextEncoder();
  const imported = await crypto.subtle.importKey("raw", utf8.encode(key.secret), HMAC, false, [
    "verify",
  ]);
  const signature = Uint8Array.from(mac[1]!.match(/../g)!, (pair) => Number.parseInt(pair, 16));
  const signed = `POST\n${FEED_PATH}\n${timestamp}\n${nonce}\n${await sha256Hex(bytes)}`;
  return (await crypto.subtle.verify(HMAC, imported, signature, utf8.encode(signed)))
    ? { status: 200, bytes }
    : { status: 401 };
}
