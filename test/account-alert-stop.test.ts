import { describe, expect, it } from "vitest";
import { alertEmailToken, openAlertEmailToken } from "../src/games/alert-email";
import { alertStopKey, alertStopUrl, openAlertStop, sealAlertStop } from "../src/games/alert-stop";

const SECRET = "k".repeat(32);
const ID = "123456789012345678";

it("binds email links to the action and rejects expired, edited or foreign tokens", async () => {
  const id = crypto.randomUUID();
  const expires = new Date(Date.now() + 60_000);
  const confirm = await alertEmailToken(SECRET, id, expires);
  const stop = await alertEmailToken(SECRET, id);
  expect(await openAlertEmailToken(SECRET, "confirm", confirm)).toBe(id);
  expect(await openAlertEmailToken(SECRET, "confirm", confirm, +expires)).toBeNull();
  expect(await openAlertEmailToken(SECRET, "unsubscribe", stop)).toBe(id);
  expect(await openAlertEmailToken(SECRET, "unsubscribe", confirm)).toBeNull();
  expect(await openAlertEmailToken(SECRET, "confirm", stop)).toBeNull();
  expect(
    await openAlertEmailToken(SECRET, "confirm", confirm.replace(id, crypto.randomUUID())),
  ).toBeNull();
  expect(await openAlertEmailToken("j".repeat(32), "confirm", confirm)).toBeNull();
});

describe("price alert stop tokens", () => {
  it("need a secret of at least 32 characters", async () => {
    expect(await alertStopKey(undefined)).toBeNull();
    expect(await alertStopKey("k".repeat(31))).toBeNull();
    expect(await alertStopKey(SECRET)).not.toBeNull();
  });

  it("seal a member ID that only the same secret opens, and never show it", async () => {
    const key = (await alertStopKey(SECRET))!;
    const token = await sealAlertStop(key, ID);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(token).not.toContain(ID);
    expect(await sealAlertStop(key, ID)).not.toBe(token); // a fresh IV each time
    expect(await openAlertStop(key, token)).toBe(ID);
    expect(await openAlertStop(key, await sealAlertStop(key, "1"))).toBe("1");
    const other = (await alertStopKey("j".repeat(32)))!;
    expect(await openAlertStop(other, token)).toBeNull();
    await expect(sealAlertStop(key, "not-an-id")).rejects.toThrow();
  });

  it("refuse an edited, cut, padded or foreign token", async () => {
    const key = (await alertStopKey(SECRET))!;
    const token = await sealAlertStop(key, ID);
    const flip = (i: number) =>
      token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1);
    for (const bad of [flip(0), flip(20), flip(token.length - 3), token.slice(0, -2), `${token}==`])
      expect(await openAlertStop(key, bad)).toBeNull();
    for (const bad of ["", "x", "!".repeat(48), "A".repeat(64), "A".repeat(65)])
      expect(await openAlertStop(key, bad)).toBeNull();
    // An 18-digit ID seals to 46 bytes: the last of 62 characters has 4 unused bits.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = alphabet.indexOf(token.at(-1)!);
    expect(token).toHaveLength(62);
    expect(await openAlertStop(key, token.slice(0, -1) + alphabet[last ^ 1])).toBeNull();
  });

  it("bind both the derived key and the sealed data to this one purpose", async () => {
    const key = (await alertStopKey(SECRET))!;
    const text = (t: string) => new TextEncoder().encode(t);
    const derived = async (info: string) =>
      crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: text(info) },
        await crypto.subtle.importKey("raw", text(SECRET), "HKDF", false, ["deriveKey"]),
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt"],
      );
    const seal = async (info: string, aad: string | null) => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const params =
        aad === null ? { name: "AES-GCM", iv } : { name: "AES-GCM", iv, additionalData: text(aad) };
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(params, await derived(info), text(ID)),
      );
      return btoa(String.fromCharCode(...iv, ...sealed))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    };
    const purpose = "two price-alert stop v1";
    expect(await openAlertStop(key, await seal(purpose, purpose))).toBe(ID); // the control
    expect(await openAlertStop(key, await seal("another purpose", purpose))).toBeNull();
    expect(await openAlertStop(key, await seal(purpose, null))).toBeNull();
    expect(await openAlertStop(key, await seal(purpose, "another purpose"))).toBeNull();
    const longest = "9".repeat(20);
    expect(await openAlertStop(key, await sealAlertStop(key, longest))).toBe(longest);
  });

  it("link to the stop page on the site origin only", async () => {
    const key = (await alertStopKey(SECRET))!;
    const url = new URL(await alertStopUrl(key, "https://togetherweown.com/a?b#c", ID));
    expect(`${url.origin}${url.pathname}`).toBe("https://togetherweown.com/alerts/stop");
    expect([...url.searchParams.keys()]).toEqual(["t"]);
    expect(await openAlertStop(key, url.searchParams.get("t")!)).toBe(ID);
  });
});
