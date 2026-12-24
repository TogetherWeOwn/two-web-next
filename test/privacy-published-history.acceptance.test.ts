// route-inventory: GET /privacy
// route-inventory: GET /privacy.md
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POLICY_FILE, POLICY_VERSION, renderPolicyPage } from "../src/privacy";
import { POLICY_MARKDOWN } from "../src/privacy-content";
import app from "./app";
import {
  compilePrivacyHistory,
  guardedPrivacyEnv,
  historyRoot,
  renderPrivacyHistory,
  type PrivacyHistoryFixture,
} from "./helpers/privacy-published-history";

let fixture: PrivacyHistoryFixture;
let fetches: number;
beforeAll(async () => {
  fixture = await compilePrivacyHistory();
});
beforeEach(() => {
  fetches = 0;
  vi.stubGlobal("fetch", async () => {
    fetches += 1;
    throw new Error("Privacy page acceptance forbids external requests");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function sha256(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

const stripHtmlComments = (html: string): string => {
  let out = "";
  let index = 0;
  while (index < html.length) {
    if (html.startsWith("<!--", index)) {
      const end = html.indexOf("-->", index + 4);
      index = end === -1 ? html.length : end + 3;
    } else {
      out += html[index];
      index += 1;
    }
  }
  return out;
};

for (const twin of ["Hono", "Kit"] as const) {
  describe(`${twin} privacy page: executed route and HTML`, () => {
    it("PH-C01 CONTROL preserves the current legal body, no JS, cache and zero state reads even with a cookie", async () => {
      const anonymous = await renderPrivacyHistory(fixture, twin);
      const signed = await renderPrivacyHistory(
        fixture,
        twin,
        "__Host-two_session=fixture.invalid",
      );
      expect(anonymous.status).toBe(200);
      expect(signed.html).toBe(anonymous.html);
      expect(signed.touches).toEqual([]);
      expect(signed.headers["cache-control"]).toBe("public, max-age=3600");
      expect(signed.headers["set-cookie"]).toBeUndefined();
      expect(signed.html).not.toMatch(/<script\b|data-island=/i);
      const body = signed.html.match(
        /<article\b[^>]*data-testid="privacy-policy"[^>]*>([\s\S]*?)<\/article>/,
      )?.[1];
      expect(body === undefined ? body : stripHtmlComments(body)).toBe(
        renderPolicyPage(POLICY_MARKDOWN, "privacy-heading"),
      );
      expect(fetches).toBe(0);
      if (twin === "Kit") expect(fixture.csr).toBe(false);
    });
  });
}

describe("privacy page: machine alternate and valid controls", () => {
  it("PH-C04 CONTROL the verified v5 source pin is present and byte-correct without historical Git objects", () => {
    expect(
      execFileSync("git", ["hash-object", "content/privacy-policy-v5.md"], {
        cwd: historyRoot,
        encoding: "utf8",
      }).trim(),
    ).toBe("77d7b1c75f5b9f0df93971facaec890ab4eddd75");
    expect(
      execFileSync("git", ["ls-files", "--error-unmatch", "content/privacy-policy-v5.md"], {
        cwd: historyRoot,
        encoding: "utf8",
      }).trim(),
    ).toBe("content/privacy-policy-v5.md");
    expect(fetches).toBe(0);
  });

  it("PH-C02 CONTROL full Hono endpoints retain public caching, Markdown revalidation and no session side effects", async () => {
    const { env, touches } = guardedPrivacyEnv();
    for (const path of ["/privacy", "/privacy.md"]) {
      const plain = await app.request(path, {}, env);
      const cookie = await app.request(
        path,
        { headers: { cookie: "__Host-two_session=fixture.invalid" } },
        env,
      );
      expect(plain.status).toBe(200);
      expect(cookie.status).toBe(200);
      expect(cookie.headers.getSetCookie()).toEqual([]);
      expect(cookie.headers.get("cache-control")).toBe("public, max-age=3600");
      expect(await cookie.text()).toBe(await plain.text());
      if (path.endsWith(".md")) {
        expect(plain.headers.get("content-type")).toContain("text/markdown");
        expect(plain.headers.get("etag")).toBeTruthy();
        const cached = await app.request(
          path,
          { headers: { "if-none-match": plain.headers.get("etag")! } },
          env,
        );
        expect(cached.status).toBe(304);
        expect(await cached.text()).toBe("");
      }
    }
    expect(touches).toEqual([]);
    expect(fetches).toBe(0);
  });

  it("PH-C03 CONTROL keeps v18 active and byte-identical, v7 inactive and historical bodies out of Kit's runtime graph", () => {
    expect(POLICY_VERSION).toBe(18);
    expect(POLICY_FILE).toBe("content/privacy-policy-v18.md");
    expect(sha256(POLICY_MARKDOWN)).toBe(
      "89b7386fab27feeaa4f45151405498d4713742a470ec0f54b1f768e60cfa6115",
    );
    expect(sha256(readFileSync(join(historyRoot, "src/privacy-content.ts")))).toBe(
      "1e756078562f59f84c12711337651d3c324ee96f724ef98c79b51b9d00d79cf3",
    );
    expect(
      fixture.modules.filter((path) => /content\/privacy-policy-v(?:[1-9]|1[0-7])\.md$/.test(path)),
    ).toEqual([]);
    expect(sha256(readFileSync(join(historyRoot, "content/privacy-policy-v7.md")))).toBe(
      "efcb8872f82f29720cf70f0bd262314cb1c21596b9b85a8cb4a6465150dcd4d7",
    );
  });
});
