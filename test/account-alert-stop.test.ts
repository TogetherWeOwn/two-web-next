import { describe, expect, it } from "vitest";
import { alertStopKey, alertStopUrl, openAlertStop, sealAlertStop } from "../src/games/alert-stop";

const SECRET = "k".repeat(32);
const ID = "123456789012345678";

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
    // A key derived for another purpose from the same secret cannot make one.
    const raw = await crypto.subtle.importKey(
      "raw",
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(SECRET)),
      "AES-GCM",
      false,
      ["encrypt"],
    );
    const iv = new Uint8Array(12);
    const forged = new Uint8Array([
      ...iv,
      ...new Uint8Array(
        await crypto.subtle.encrypt({ name: "AES-GCM", iv }, raw, new TextEncoder().encode(ID)),
      ),
    ]);
    const b64 = btoa(String.fromCharCode(...forged))
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    expect(await openAlertStop(key, b64.replace(/=+$/, ""))).toBeNull();
  });

  it("link to the stop page on the site origin only", async () => {
    const key = (await alertStopKey(SECRET))!;
    const url = new URL(await alertStopUrl(key, "https://togetherweown.com/a?b#c", ID));
    expect(`${url.origin}${url.pathname}`).toBe("https://togetherweown.com/alerts/stop");
    expect([...url.searchParams.keys()]).toEqual(["t"]);
    expect(await openAlertStop(key, url.searchParams.get("t")!)).toBe(ID);
  });
});
