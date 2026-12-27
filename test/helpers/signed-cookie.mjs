// Independent wire fixture for Node and Worker tests. Keep this separate from
// the application codec so changes to the signed bytes still fail parity.
const utf8 = new TextEncoder();
const hmac = { name: "HMAC", hash: "SHA-256" };
const key = (secret, usage) =>
  crypto.subtle.importKey("raw", utf8.encode(secret), hmac, false, [usage]);

/**
 * @param {string} name
 * @param {string} value
 * @param {string} secret
 * @param {{path?: string, secure: boolean, httpOnly?: boolean, sameSite?: string, maxAge?: number}} options
 */
export async function serializeSigned(name, value, secret, options) {
  const { path = "/", secure, httpOnly, sameSite, maxAge } = options;
  const bytes = await crypto.subtle.sign(hmac, await key(secret, "sign"), utf8.encode(value));
  const signature = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const parts = [`${name}=${encodeURIComponent(`${value}.${signature}`)}`];
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  parts.push(`Path=${path}`);
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  if (sameSite) parts.push(`SameSite=${sameSite}`);
  return parts.join("; ");
}

/**
 * @param {string} header
 * @param {string} secret
 * @param {string} [name]
 * @returns {Promise<Record<string, string | false>>}
 */
export async function parseSigned(header, secret, name) {
  const verificationKey = await key(secret, "verify");
  const cookies = Object.create(null);
  const seen = new Set();
  for (const pair of header.split(";")) {
    const eq = pair.indexOf("=");
    if (eq < 1) continue;
    const label = pair.slice(0, eq).trim();
    if ((name && label !== name) || seen.has(label)) continue;
    const raw = pair.slice(eq + 1).trim();
    const wire =
      raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    if (/["\\]/.test(wire)) continue;
    // The first syntactically valid pair wins even if its signature is wrong.
    seen.add(label);
    let decoded;
    try {
      decoded = decodeURIComponent(wire.replace(/%(?![\da-f]{2})/gi, "%25"));
    } catch {
      continue;
    }
    const dot = decoded.lastIndexOf(".");
    if (dot < 0) continue;
    const value = decoded.slice(0, dot);
    const signature = decoded.slice(dot + 1);
    if (!/^[a-zA-Z0-9+/]{43}=$/.test(signature)) continue;
    const mac = Uint8Array.from(atob(signature), (character) => character.charCodeAt(0));
    cookies[label] = (await crypto.subtle.verify(hmac, verificationKey, mac, utf8.encode(value)))
      ? value
      : false;
  }
  return cookies;
}
