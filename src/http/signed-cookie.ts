const hmac = { name: "HMAC", hash: "SHA-256" };
const utf8 = new TextEncoder();

function importKey(secret: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey("raw", utf8.encode(secret), hmac, false, [usage]);
}

async function encodeSignedValue(value: string, secret: string): Promise<string> {
  const key = await importKey(secret, "sign");
  const mac = await crypto.subtle.sign(hmac.name, key, utf8.encode(value));
  return encodeURIComponent(`${value}.${btoa(String.fromCharCode(...new Uint8Array(mac)))}`);
}

/** Select the first wire-valid pair for each requested name, before verifying any MAC. */
export function signedCookiePairs(header: string | null, names: ReadonlySet<string>) {
  const encoded = new Map<string, string>();
  for (const pair of (header ?? "").split(";")) {
    const separator = pair.indexOf("=");
    if (separator < 0) continue;
    const name = pair.slice(0, separator).replace(/^[ \t]+|[ \t]+$/g, "");
    if (!names.has(name) || encoded.has(name)) continue;
    const raw = pair.slice(separator + 1).replace(/^[ \t]+|[ \t]+$/g, "");
    const value =
      raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    // Hono permits printable ASCII except quote, semicolon, and backslash.
    if (/^[\x20-\x21\x23-\x3a\x3c-\x5b\x5d-\x7e]*$/.test(value)) encoded.set(name, value);
  }
  return encoded;
}

/** Hono's tolerant cookie decode: on a malformed escape, decode only the well-formed runs. */
function decodeLikeHono(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
}

/** Verify an encoded wire value. The MAC covers the value, independent of the cookie name. */
export async function verifySignedCookie(
  encoded: string | undefined,
  secret: string,
  mode: "strict" | "hono" = "strict",
): Promise<string | null> {
  // Hono imports the key even when the requested pair is missing. An import
  // failure propagates, while a failure to verify a signature invalidates the pair.
  const honoKey = mode === "hono" ? await importKey(secret, "verify") : undefined;
  if (encoded === undefined || !secret) return null;
  let value: string;
  let mac: Uint8Array<ArrayBuffer>;
  try {
    const decoded = mode === "hono" ? decodeLikeHono(encoded) : decodeURIComponent(encoded);
    const separator = decoded.lastIndexOf(".");
    if (separator < 0) return null;
    value = decoded.slice(0, separator);
    const signature = decoded.slice(separator + 1);
    if (!/^[A-Za-z0-9+/]{43}=$/.test(signature)) return null;
    mac = Uint8Array.from(atob(signature), (byte) => byte.charCodeAt(0));
  } catch {
    return null;
  }
  const key = honoKey ?? (await importKey(secret, "verify"));
  try {
    return (await crypto.subtle.verify(hmac.name, key, mac, utf8.encode(value))) ? value : null;
  } catch (error) {
    if (mode === "hono") return null;
    throw error;
  }
}

/** Hono getSignedCookie for one name: no Cookie header reads nothing, else first pair then MAC. */
export async function readSignedCookie(request: Request, name: string, secret: string) {
  const header = request.headers.get("cookie");
  if (!header) return null;
  return verifySignedCookie(signedCookiePairs(header, new Set([name])).get(name), secret, "hono");
}

const scope = { path: "/", secure: true, httpOnly: true, sameSite: "lax" } as const;

function checkScope(name: string, ageSeconds: number | undefined) {
  if (!/^__Host-[\w!#$%&'*.^`|~+-]+$/.test(name)) throw new Error("Invalid host cookie name");
  if (
    ageSeconds !== undefined &&
    (!Number.isInteger(ageSeconds) || ageSeconds < 0 || ageSeconds > 34_560_000)
  ) {
    throw new RangeError("Invalid cookie Max-Age");
  }
}

function cookieLine(name: string, encoded: string, ageSeconds: number | undefined) {
  checkScope(name, ageSeconds);
  const age = ageSeconds === undefined ? "" : `; Max-Age=${ageSeconds}`;
  return `${name}=${encoded}${age}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

/** Raw Set-Cookie for a Response; attribute order matches Hono for this scope. */
export async function signedCookieHeader(
  name: string,
  value: string,
  secret: string,
  ageSeconds?: number,
) {
  checkScope(name, ageSeconds);
  return cookieLine(name, await encodeSignedValue(value, secret), ageSeconds);
}

/** Raw expiring Set-Cookie; matches Hono's deleteCookie for this scope. */
export function clearedCookieHeader(name: string) {
  return cookieLine(name, "", 0);
}

type CookieWriter = {
  set(
    name: string,
    value: string,
    options: typeof scope & {
      maxAge?: number;
      encode: (value: string) => string;
    },
  ): void;
};

/** For load/action event.cookies; the signed value is already percent-encoded. */
export async function setSignedEventCookie(
  cookies: CookieWriter,
  name: string,
  value: string,
  secret: string,
  ageSeconds?: number,
): Promise<void> {
  checkScope(name, ageSeconds);
  cookies.set(name, await encodeSignedValue(value, secret), {
    ...scope,
    ...(ageSeconds === undefined ? {} : { maxAge: ageSeconds }),
    encode: (encoded) => encoded,
  });
}
