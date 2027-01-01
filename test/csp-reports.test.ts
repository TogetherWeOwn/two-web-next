// route-inventory: POST /csp-reports
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "./app";
import {
  MAX_CSP_REPORT_BYTES,
  cspReportLogFields,
  extractCspReport,
  parseCspSampleRate,
  readCappedBody,
  shouldSampleReport,
} from "../src/csp-reports";
import type { Env } from "../src/env";
import { fetchApp, requestApp } from "./helpers/fetch-app";

const env: Env = {
  APP_URL: "https://next.example.test",
  DISCORD_CLIENT_ID: "client-id",
  DISCORD_GUILD_ID: "326474832151838730",
  DISCORD_INVITE_URL: "https://discord.gg/configured",
  DISCORD_CLIENT_SECRET: "client-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
};

afterEach(() => {
  vi.restoreAllMocks();
});

const noDbEnv = {
  ...env,
  SESSION_STORE: new Proxy(
    {},
    {
      get: () => {
        throw new Error("csp-reports must not touch the session store");
      },
    },
  ),
  ROSTER_STORE: new Proxy(
    {},
    {
      get: () => {
        throw new Error("csp-reports must not touch the roster store");
      },
    },
  ),
} as unknown as Env;

const post = (body: BodyInit | null | undefined, e: Env = env, headers: HeadersInit = {}) =>
  fetchApp(new Request(new URL("/csp-reports", e.APP_URL), { method: "POST", body, headers }), e, {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext);

const classicBody = () =>
  JSON.stringify({
    "csp-report": {
      "document-uri": "http://localhost/",
      "violated-directive": "script-src",
      "blocked-uri": "inline",
      "source-file": "http://localhost/",
      "line-number": 1,
    },
  });

describe("POST /csp-reports sink (TOG-10107)", () => {
  it("pins the 8 KB cap", () => {
    expect(MAX_CSP_REPORT_BYTES).toBe(8192);
  });

  it("logs a blocked inline script report and answers 204", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await post(classicBody(), env, { "content-type": "application/csp-report" });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("csp.report.violation", {
      blocked_uri: "inline",
      violated_directive: "script-src",
      document_uri: "http://localhost/",
      source_file: "http://localhost/",
      line_number: 1,
    });
  });

  it("logs the newer Reporting API shape too", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await post(
      JSON.stringify([
        {
          body: {
            blockedURL: "inline",
            effectiveDirective: "script-src-elem",
            url: "http://localhost/",
          },
        },
      ]),
      env,
      { "content-type": "application/reports+json" },
    );
    expect(res.status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("csp.report.violation", {
      blocked_uri: "inline",
      violated_directive: "script-src-elem",
      document_uri: "http://localhost/",
      source_file: null,
      line_number: null,
    });
  });

  it("answers 204 with sampled accounting for malformed bodies, silent for empty", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Not JSON and valid JSON that is not a report: the browser must see 204
    // in every case (a 4xx makes it retry, and a report endpoint that retries
    // is a flood amplifier), and each gets one sampled `csp.report.malformed`
    // row carrying a byte count only. Empty stays the silent heartbeat.
    for (const body of ["not-json{{{", JSON.stringify({ hello: "world" })]) {
      const res = await post(body);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
    }
    expect((await post(null)).status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(2);
    for (const call of warn.mock.calls) {
      expect(call[0]).toBe("csp.report.malformed");
      expect(call[1]).toEqual({ bytes: expect.any(Number) });
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain("not-json{{{");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("hello");
  });

  it("drops oversize bodies before parsing under their own log key", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await post("x".repeat(MAX_CSP_REPORT_BYTES + 1));
    expect(res.status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("csp.report.dropped_oversize", {
      bytes: MAX_CSP_REPORT_BYTES + 1,
    });
  });

  it("cancels one byte over the stream cap despite a lying content-length", async () => {
    let pulls = 0;
    const cancel = vi.fn();
    const stream = new ReadableStream(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(pulls <= 8 ? MAX_CSP_REPORT_BYTES / 8 : 1));
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const req = new Request("https://next.example.test/csp-reports", {
      method: "POST",
      body: stream,
      headers: { "content-length": "1" },
      duplex: "half",
    } as RequestInit);
    const capped = await readCappedBody(req);
    expect(capped).toEqual({ text: "", truncated: true, bytes: MAX_CSP_REPORT_BYTES + 1 });
    expect(pulls).toBe(9);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("discards a single large overflow chunk and never pulls the next chunk", async () => {
    let pulls = 0;
    const cancel = vi.fn();
    const stream = new ReadableStream(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(64 * 1024));
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const req = new Request("https://next.example.test/csp-reports", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(await readCappedBody(req)).toEqual({ text: "", truncated: true, bytes: 64 * 1024 });
    expect(pulls).toBe(1);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("does not pull a body whose declared length exceeds the cap", async () => {
    const pull = vi.fn();
    const stream = new ReadableStream({ pull }, { highWaterMark: 0 });
    const req = new Request("https://next.example.test/csp-reports", {
      method: "POST",
      body: stream,
      duplex: "half",
      headers: { "content-length": String(MAX_CSP_REPORT_BYTES + 1) },
    } as RequestInit);
    expect(await readCappedBody(req)).toEqual({
      text: "",
      truncated: true,
      bytes: MAX_CSP_REPORT_BYTES + 1,
    });
    expect(pull).not.toHaveBeenCalled();
    await req.body?.cancel();
  });

  it("accepts a body whose declared length is exactly at the cap", async () => {
    const body = "x".repeat(MAX_CSP_REPORT_BYTES);
    const req = new Request("https://next.example.test/csp-reports", {
      method: "POST",
      body,
      headers: { "content-length": String(MAX_CSP_REPORT_BYTES) },
    });
    expect(await readCappedBody(req)).toEqual({
      text: body,
      truncated: false,
      bytes: MAX_CSP_REPORT_BYTES,
    });
  });

  it("accepts multiple chunks whose total is exactly at the cap", async () => {
    const prefix = "x".repeat(MAX_CSP_REPORT_BYTES - 1);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(prefix));
        controller.enqueue(encoder.encode("y"));
        controller.close();
      },
    });
    const req = new Request("https://next.example.test/csp-reports", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);
    expect(await readCappedBody(req)).toEqual({
      text: `${prefix}y`,
      truncated: false,
      bytes: MAX_CSP_REPORT_BYTES,
    });
  });

  it("touches no session, cookie, or database — 204 with the app DB down", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const forged = `__Host-two_session=${encodeURIComponent("two_forged-token")}.bad`;
    const res = await requestApp(
      "/csp-reports",
      { method: "POST", body: classicBody(), headers: { cookie: forged } },
      noDbEnv,
    );
    expect(res.status).toBe(204);
    expect(res.headers.getSetCookie()).toHaveLength(0);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("never logs the raw report body, which is attacker-shaped", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const report = JSON.parse(classicBody()) as { "csp-report": Record<string, unknown> };
    report["csp-report"]["evil-probe"] = "exfil-probe-marker-abc123";
    const res = await post(JSON.stringify(report));
    expect(res.status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("exfil-probe-marker-abc123");
    expect(warn).toHaveBeenCalledWith(
      "csp.report.violation",
      expect.objectContaining({ blocked_uri: "inline" }),
    );
  });

  it("writes nothing when the sample rate is zero", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await post(classicBody(), { ...env, CSP_REPORT_SAMPLE_RATE: "0.0" });
    expect(res.status).toBe(204);
    expect(warn).not.toHaveBeenCalled();
  });

  it("an unparseable sample rate keeps logging instead of blinding the sink", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const getSampleRate = vi.fn(() => "0");
    const silentEnv = {
      ...env,
      get CSP_REPORT_SAMPLE_RATE() {
        return getSampleRate();
      },
    };
    expect((await post(classicBody(), silentEnv)).status).toBe(204);
    expect(getSampleRate).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();

    vi.resetModules();
    const { default: freshApp } = await import("./app");
    const res = await freshApp.request(
      "/csp-reports",
      { method: "POST", body: classicBody() },
      { ...env, CSP_REPORT_SAMPLE_RATE: "typo" },
    );
    expect(res.status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith("operator.config.invalid", {
      variable: "CSP_REPORT_SAMPLE_RATE",
      action: "using_default",
    });
    expect(warn).toHaveBeenCalledWith("csp.report.violation", expect.any(Object));

    warn.mockClear();
    expect((await post(classicBody(), silentEnv)).status).toBe(204);
    expect(getSampleRate).toHaveBeenCalledTimes(2);
    expect(
      (await freshApp.request("/csp-reports", { method: "POST", body: classicBody() }, silentEnv))
        .status,
    ).toBe(204);
    expect(getSampleRate).toHaveBeenCalledTimes(3);
    expect(warn).not.toHaveBeenCalled();
  });

  it("selects the Reporting API endpoint in the CSP and drops the deprecated report-uri", async () => {
    const res = await app.request("/about", {}, env);
    const directives = res.headers.get("content-security-policy")?.split("; ");
    expect(directives?.some((directive) => directive.startsWith("report-uri"))).toBe(false);
    expect(directives).toContain("report-to csp-endpoint");
    expect(res.headers.get("reporting-endpoints")).toBe('csp-endpoint="/csp-reports"');
  });

  it("omits the legacy Report-To header instead of advertising an invalid relative URL", async () => {
    const res = await app.request("/about", {}, env);
    expect(res.headers.get("report-to")).toBeNull();
  });
});

describe("extractCspReport", () => {
  it("unwraps the classic shape and the Reporting API first-body shape", () => {
    expect(extractCspReport(classicBody())).toEqual({
      "document-uri": "http://localhost/",
      "violated-directive": "script-src",
      "blocked-uri": "inline",
      "source-file": "http://localhost/",
      "line-number": 1,
    });
    expect(extractCspReport(JSON.stringify([{ body: { blockedURL: "inline" } }]))).toEqual({
      blockedURL: "inline",
    });
    expect(extractCspReport(JSON.stringify([{ blockedURL: "inline" }]))).toEqual({
      blockedURL: "inline",
    });
  });

  it("returns null for anything unrecognisable", () => {
    for (const raw of ["", "not-json{{{", "42", '"str"', "[1,2]", '{"hello":"world"}']) {
      expect(extractCspReport(raw)).toBeNull();
    }
  });
});

describe("cspReportLogFields", () => {
  it("collapses non-scalar values to null — never nested attacker data", () => {
    expect(
      cspReportLogFields({
        "blocked-uri": ["inline"],
        "violated-directive": { evil: true },
        "document-uri": 42,
        "source-file": "x",
        "line-number": "1",
      }),
    ).toEqual({
      blocked_uri: null,
      violated_directive: null,
      document_uri: null,
      source_file: null,
      line_number: null,
    });
  });
});

describe("parseCspSampleRate / shouldSampleReport", () => {
  it("defaults to 1.0, clamps out-of-range, survives typos", () => {
    expect(parseCspSampleRate(undefined)).toBe(1.0);
    expect(parseCspSampleRate("0.5")).toBe(0.5);
    expect(parseCspSampleRate("2")).toBe(1);
    expect(parseCspSampleRate("-1")).toBe(0);
    expect(parseCspSampleRate("typo")).toBe(1.0);
    expect(parseCspSampleRate("")).toBe(1.0);
  });

  it("edges mirror legacy: >= 1.0 always logs, <= 0.0 never does", () => {
    expect(shouldSampleReport(1.0, () => 0.999)).toBe(true);
    expect(shouldSampleReport(0.0, () => 0.0)).toBe(false);
    expect(shouldSampleReport(0.5, () => 0.4)).toBe(true);
    expect(shouldSampleReport(0.5, () => 0.6)).toBe(false);
  });
});
