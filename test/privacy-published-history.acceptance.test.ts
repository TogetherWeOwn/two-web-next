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

describe("Kit privacy page", () => {
  it("preserves the current legal body, no JS, public load cache and zero state reads", async () => {
    const signed = await renderPrivacyHistory(fixture);
    expect(signed.status).toBe(200);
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
    expect(fixture.csr).toBe(false);
  });
});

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

  it("PH-C02 CONTROL public responses retain caching, Markdown revalidation and no session side effects", async () => {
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
      expect(plain.headers.get("cache-control")).toBe("public, max-age=3600");
      expect(cookie.headers.get("cache-control")).toBe(
        path.endsWith(".md") ? "public, max-age=3600" : "private, no-store",
      );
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

  it("PH-C03 CONTROL keeps v20 active and byte-identical, v7 inactive and historical bodies out of Kit's runtime graph", () => {
    expect(POLICY_VERSION).toBe(20);
    expect(POLICY_FILE).toBe("content/privacy-policy-v20.md");
    expect(sha256(POLICY_MARKDOWN)).toBe(
      "8988172d89a9ad54343578dcc479d761c22750480d7d318858f0e3f218cd5c31",
    );
    expect(sha256(readFileSync(join(historyRoot, "src/privacy-content.ts")))).toBe(
      "b02cfd507703202daa59fb52b375921472182fdb0095f1f6a755b364feb44399",
    );
    expect(
      fixture.modules.filter((path) => /content\/privacy-policy-v(?:[1-9]|1[0-9])\.md$/.test(path)),
    ).toEqual([]);
    expect(sha256(readFileSync(join(historyRoot, "content/privacy-policy-v19.md")))).toBe(
      "643b59782502fdbf1908b00606aeb1b53d6239dc179af04852a861234931d0c3",
    );
    expect(sha256(readFileSync(join(historyRoot, "content/privacy-policy-v7.md")))).toBe(
      "efcb8872f82f29720cf70f0bd262314cb1c21596b9b85a8cb4a6465150dcd4d7",
    );
  });
});
