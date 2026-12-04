import { sql } from "drizzle-orm";
import type { Db } from "../db";
import { memberAlertEmails, memberGameLists } from "../db/schema";
import type { Env } from "../env";
import { alertEmailTablePresent } from "./alert-email";

// One-click stop links for price alert DMs (Privacy and Legal ruling, #3263).
// A token is the member ID sealed with AES-GCM under a key derived from
// ALERT_STOP_SECRET for this one purpose: it opens nothing else, and a stop URL
// in a log or trace names no Discord ID. Tokens never expire; stopping is
// harmless to repeat, and rotating the secret retires every link.

const PURPOSE = new TextEncoder().encode("two price-alert stop v1");
const MIN_SECRET_CHARS = 32;
const IV_BYTES = 12;
const snowflake = /^[0-9]{1,20}$/;
// IV, 1-20 ID digits and the 16-byte tag (29-48 bytes), in unpadded base64url.
const tokenShape = /^[A-Za-z0-9_-]{39,64}$/;
export const ALERT_STOP_PATH = "/alerts/stop";

export const alertStopConfigured = (secret: string | undefined) =>
  (secret ?? "").length >= MIN_SECRET_CHARS;

export function kitAlertStopFamily(env: Pick<Env, "ALERT_STOP_SECRET">) {
  return {
    flag: alertStopConfigured(env.ALERT_STOP_SECRET) ? "true" : undefined,
    routes: [
      { method: "GET", path: ALERT_STOP_PATH, enabled: true, reads: "public" },
      { method: "POST", path: ALERT_STOP_PATH, enabled: true, reads: "public" },
    ],
  } as const;
}

export async function alertStopKey(secret: string | undefined): Promise<CryptoKey | null> {
  if (!alertStopConfigured(secret)) return null;
  const base = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: PURPOSE },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const decode = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function sealAlertStop(key: CryptoKey, memberId: string) {
  if (!snowflake.test(memberId)) throw new Error("Not a member ID");
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: PURPOSE },
    key,
    new TextEncoder().encode(memberId),
  );
  const token = new Uint8Array(IV_BYTES + sealed.byteLength);
  token.set(iv);
  token.set(new Uint8Array(sealed), IV_BYTES);
  return encode(token);
}

/** The member ID a token seals, or null for any token this key did not make. */
export async function openAlertStop(key: CryptoKey, token: string): Promise<string | null> {
  if (!tokenShape.test(token)) return null;
  try {
    const bytes = decode(token);
    // atob ignores the unused low bits of the last character; only the canonical spelling opens.
    if (encode(bytes) !== token) return null;
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, IV_BYTES), additionalData: PURPOSE },
      key,
      bytes.subarray(IV_BYTES),
    );
    const memberId = new TextDecoder().decode(opened);
    return snowflake.test(memberId) ? memberId : null;
  } catch {
    return null;
  }
}

/** The stop page URL on the site origin for a member's DM. */
export async function alertStopUrl(key: CryptoKey, appUrl: string, memberId: string) {
  const url = new URL(ALERT_STOP_PATH, new URL(appUrl).origin);
  url.searchParams.set("t", await sealAlertStop(key, memberId));
  return url.href;
}

/** Turns off every price alert the member has, email and Discord; returns how many. */
export async function stopPriceAlerts(db: Db, memberId: string) {
  try {
    const clear = (conn: Pick<Db, "execute">) =>
      conn.execute(sql`
      UPDATE ${memberGameLists} SET alert_email = false, alert_discord = false,
        alert_below_cents = NULL, alert_set_at = NULL
      WHERE member_id = ${memberId} AND (alert_email OR alert_discord)
      RETURNING igdb_id`);
    const rows = (await alertEmailTablePresent(db))
      ? await db.transaction(async (tx) => {
          await tx.execute(sql`DELETE FROM ${memberAlertEmails} WHERE member_id = ${memberId}`);
          return clear(tx);
        })
      : await clear(db);
    return rows.length;
  } catch {
    // Driver errors carry the bound member ID.
    throw new Error("Price alert stop failed");
  }
}
