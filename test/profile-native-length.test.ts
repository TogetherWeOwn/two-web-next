import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { createContext, runInContext } from "node:vm";
import type { AddressInfo } from "node:net";
import { serializeSigned } from "hono/utils/cookie";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright";
import type { Env } from "../src/env";
import {
  PROFILE_HONEY_FIELD,
  PROFILE_OPENED_AT_FIELD,
  profileClientErrors,
} from "../src/islands/contracts";
import { profilesApp } from "../src/profiles/routes";
import { createMemoryProfileStore } from "../src/profiles/store";
import { createMemorySessionStore, hashToken, newSessionToken } from "../src/sessions";

const ID = "100000000000000001";
const env = {
  APP_URL: "https://next.example.test",
  SESSION_SECRET: "test-session-secret-at-least-32-bytes-long",
} as Env;
const alphabets = [
  { name: "BMP", text: (length: number) => "遊".repeat(length), units: 1000 },
  { name: "astral", text: (length: number) => "🎮".repeat(length), units: 2000 },
  {
    name: "mixed",
    text: (length: number) => "遊🎮".repeat(Math.floor(length / 2)) + (length % 2 ? "遊" : ""),
    units: 1500,
  },
];
const paths = ["native POST", "island PATCH"] as const;
type Fields = { bio: string; games_text: string; timezone: string };

async function setup(leaderboardOptOut = false) {
  const sessions = createMemorySessionStore();
  const token = newSessionToken();
  await sessions.create({
    tokenHash: await hashToken(token),
    userId: ID,
    username: "alice",
    avatar: null,
    member: true,
    moderator: false,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  const cookie = (
    await serializeSigned("__Host-two_session", token, env.SESSION_SECRET, {
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    })
  ).split(";")[0]!;
  const member = {
    id: ID,
    username: "alice",
    avatar: null,
    bio: null,
    games: [],
    timezone: null,
    leaderboardOptOut,
  };
  const store = createMemoryProfileStore([member]);
  const save = vi.spyOn(store, "save");
  const app = profilesApp({
    sessionStore: sessions,
    store,
    accessLog: async () => true,
    throttle: async () => ({ limited: false }),
  });
  const html = async () => (await app.request("/profile", { headers: { cookie } }, env)).text();
  const submit = (
    path: (typeof paths)[number],
    fields: Fields,
    trap: Record<string, string> = {},
  ) => {
    const body = {
      ...fields,
      [PROFILE_HONEY_FIELD]: "",
      [PROFILE_OPENED_AT_FIELD]: String(Date.now() - 5000),
      ...trap,
    };
    return app.request(
      `/members/${ID}`,
      path === "native POST"
        ? {
            method: "POST",
            headers: {
              cookie,
              origin: env.APP_URL,
              "content-type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({ _method: "PATCH", ...body }).toString(),
          }
        : {
            method: "PATCH",
            headers: {
              cookie,
              origin: env.APP_URL,
              "content-type": "application/json",
              accept: "application/json",
            },
            body: JSON.stringify(body),
          },
      env,
    );
  };
  return { app, cookie, store, save, html, submit };
}

function expectCodePointForm(html: string, formKind: "GET" | "native POST 422") {
  // HTML maxlength counts UTF-16 units and can stop submission before either
  // code-point validator runs. Omitting it also lets over-limit no-JS input
  // reach the server's established errors instead of being silently truncated.
  for (const name of ["bio", "games_text"]) {
    const textarea = html.match(new RegExp(`<textarea\\b[^>]*name="${name}"[^>]*>`))?.[0];
    expect(textarea).toBeDefined();
    expect(textarea).not.toMatch(/\bmaxlength\s*=/i);
  }
  expect(html).toContain(`<form method="post" action="/members/${ID}"`);
  expect(html).toContain('name="_method" value="PATCH"');
  expect(html).toContain(`name="${PROFILE_HONEY_FIELD}" tabindex="-1" autocomplete="off"`);
  expect(html).toContain(`name="${PROFILE_OPENED_AT_FIELD}"`);
  expect(html).toContain('type="submit" data-testid="profile-save"');
  if (formKind === "native POST 422") {
    // A reset would restore the rejected draft, not the saved profile.
    const cancelControls = html.match(/<[^>]*\bdata-testid="profile-cancel"[^>]*>/g);
    expect(cancelControls).toEqual([
      `<a class="btn profile-secondary" href="/members/${ID}" data-testid="profile-cancel">`,
    ]);
    expect(cancelControls?.[0]).not.toMatch(/\btype\s*=\s*["']reset["']/i);
  } else {
    expect(html).toContain('type="reset" data-testid="profile-cancel"');
  }
}

for (const path of paths) {
  describe(`${path}: code-point boundaries (in-memory fixtures only)`, () => {
    it.each(alphabets)(
      "submits $name boundary values without UTF-16 truncation",
      async ({ text, units }) => {
        const { html, submit, store, save } = await setup();
        const bio = text(1000);
        const games = Array.from({ length: 20 }, (_, i) => String(i) + text(80 - String(i).length));
        const list = games.join("\n");
        const games_text = list + " ".repeat(1700 - [...list].length);
        const fields = { bio, games_text, timezone: "Europe/London" };
        expect([...bio]).toHaveLength(1000);
        expect(bio.length).toBe(units);
        expect([...games_text]).toHaveLength(1700);
        expect(games.every((game) => [...game].length === 80)).toBe(true);
        expectCodePointForm(await html(), "GET");
        expect(profileClientErrors(fields)).toEqual({});
        const response = await submit(path, fields);
        expect(response.status).toBe(path === "native POST" ? 303 : 200);
        if (path === "native POST") expect(response.headers.get("location")).toBe(`/members/${ID}`);
        else expect(await response.json()).toEqual({ saved: true, message: "Profile saved." });
        expect(save).toHaveBeenCalledExactlyOnceWith(ID, { bio, games, timezone: "Europe/London" });
        expect(store.rows.get(ID)).toMatchObject({ bio, games });
      },
    );

    for (const alphabet of alphabets) {
      it.each([
        {
          name: "bio",
          fields: { bio: alphabet.text(1001), games_text: "Halo", timezone: "" },
          error: "Keep your bio to 1000 characters or fewer.",
        },
        {
          name: "raw games text",
          fields: { bio: "", games_text: alphabet.text(80) + " ".repeat(1621), timezone: "" },
          error: "Games list is too long.",
        },
        {
          name: "game name",
          fields: { bio: "", games_text: alphabet.text(81), timezone: "" },
          error: "Keep each game name to 80 characters or fewer.",
        },
        {
          name: "game count",
          fields: {
            bio: "",
            games_text: Array.from({ length: 21 }, (_, i) => String(i) + alphabet.text(1)).join(
              "\n",
            ),
            timezone: "",
          },
          error: "Add no more than 20 games.",
        },
      ])(`rejects ${alphabet.name} over-limit $name without saving`, async ({ fields, error }) => {
        const { html, submit, save } = await setup();
        expectCodePointForm(await html(), "GET");
        const response = await submit(path, fields);
        expect(response.status).toBe(422);
        if (path === "native POST") {
          const invalidHtml = await response.text();
          expect(invalidHtml).toContain(error);
          expect(invalidHtml).toContain(fields.bio);
          expect(invalidHtml).toContain(fields.games_text);
          expectCodePointForm(invalidHtml, "native POST 422");
        } else {
          expect(await response.json()).toEqual({
            error: "invalid",
            fields: { [error.startsWith("Keep your bio") ? "bio" : "games"]: error },
          });
        }
        expect(save).not.toHaveBeenCalled();
      });
    }

    it("preserves whitespace normalization and ordered deduplication", async () => {
      const { submit, save } = await setup();
      const games = Array.from({ length: 20 }, (_, i) => `${i}🎮`);
      const fields = {
        bio: "  遊🎮  ",
        games_text: ["", ...games, ` ${games[0]} `, " "].join("\r\n"),
        timezone: "",
      };
      expect(profileClientErrors(fields)).toEqual({});
      expect((await submit(path, fields)).status).toBe(path === "native POST" ? 303 : 200);
      expect(save).toHaveBeenCalledExactlyOnceWith(ID, { bio: "遊🎮", games, timezone: null });
    });

    const noWriteCases: { fields: Fields; trap: Record<string, string>; status: number }[] = [
      { fields: { bio: "bad\u0000bio", games_text: "Halo", timezone: "" }, trap: {}, status: 422 },
      {
        fields: { bio: "Hello", games_text: "Halo", timezone: "" },
        trap: { [PROFILE_HONEY_FIELD]: "spam" },
        status: path === "native POST" ? 303 : 200,
      },
      {
        fields: { bio: "Hello", games_text: "Halo", timezone: "" },
        trap: { [PROFILE_OPENED_AT_FIELD]: String(Date.now() + 60_000) },
        status: path === "native POST" ? 303 : 200,
      },
    ];
    it.each(noWriteCases)(
      "preserves control and honeypot no-write behavior ($status)",
      async ({ fields, trap, status }) => {
        const { submit, save } = await setup();
        expect((await submit(path, fields, trap)).status).toBe(status);
        expect(save).not.toHaveBeenCalled();
      },
    );
  });
}

describe("real island binder: oversized synthetic lists", () => {
  it.each([
    {
      name: "distinct short names",
      tail: [],
      errors: ["Games list is too long.", "Add no more than 20 games."],
    },
    {
      name: "invalid tail after too many names",
      tail: ["🎮".repeat(81), "bad\u0000game"],
      errors: [
        "Remove control or invisible characters.",
        "Games list is too long.",
        "Keep each game name to 80 characters or fewer.",
        "Add no more than 20 games.",
      ],
    },
  ])("rejects $name without quadratic membership scans or a request", ({ tail, errors }) => {
    const lines = [...Array.from({ length: 100_000 }, (_, i) => `${i}🎮`), ...tail];
    const games = lines.join("\n");
    const listeners = new Map<string, (event: { preventDefault: () => void }) => void>();
    type Element = {
      textContent: string;
      children: Element[];
      setAttribute: ReturnType<typeof vi.fn>;
      appendChild: (child: Element) => void;
      focus: ReturnType<typeof vi.fn>;
      addEventListener: ReturnType<typeof vi.fn>;
    };
    const element = (): Element => ({
      textContent: "",
      children: [],
      setAttribute: vi.fn(),
      appendChild(child) {
        this.children.push(child);
      },
      focus: vi.fn(),
      addEventListener: vi.fn(),
    });
    const insertBefore = vi.fn();
    const fetch = vi.fn();
    const preventDefault = vi.fn();
    const form = {
      elements: {
        bio: { value: "" },
        games_text: { value: games },
        timezone: { value: "" },
        website: { value: "" },
        formOpenedAt: { value: String(Date.now() - 5000) },
      },
      parentNode: { insertBefore },
      addEventListener: (
        event: string,
        listener: (event: { preventDefault: () => void }) => void,
      ) => listeners.set(event, listener),
    };
    const root = {
      getAttribute: () => ID,
      querySelector: (selector: string) => (selector === "form" ? form : null),
      querySelectorAll: () => [],
      // document.querySelector hands every selector this root, including the
      // new-member call to action, so the binder attaches its click listener here.
      addEventListener: vi.fn(),
    };
    const sandbox = createContext({
      document: { querySelector: () => root, createElement: element },
      fetch,
      submit: () => listeners.get("submit")!({ preventDefault }),
      membershipBudget: lines.length * 2,
    });
    // Count potential linear-array membership work in the binder's own realm.
    // Stop old quadratic code early; the assertion is deterministic, not a timer.
    runInContext(
      `
      var scanned = 0;
      ["indexOf", "includes"].forEach(function (method) {
        var original = Array.prototype[method];
        Array.prototype[method] = function () {
          scanned += this.length;
          if (scanned > membershipBudget) throw new Error("Quadratic membership scan budget exceeded");
          return original.apply(this, arguments);
        };
      });
    `,
      sandbox,
    );
    runInContext(readFileSync("public/islands/member-profile.js", "utf8"), sandbox);
    let failure: string | undefined;
    try {
      runInContext("submit()", sandbox, { timeout: 5000 });
    } catch (error) {
      failure = (error as Error).message;
    }
    expect(failure).toBeUndefined();
    expect(runInContext("scanned", sandbox)).toBeLessThanOrEqual(lines.length * 2);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(insertBefore).toHaveBeenCalledOnce();
    const alert = insertBefore.mock.calls[0]![0] as Element;
    expect(alert.setAttribute).toHaveBeenCalledWith("role", "alert");
    // Field errors render as summary links; read the link text.
    expect(
      alert.children[0]!.children.map(
        (child) => child.children[0]?.textContent || child.textContent,
      ),
    ).toEqual(errors);
    expect(alert.focus).toHaveBeenCalledOnce();
    expect(form.elements.games_text.value).toBe(games);
  });
});

// Opt in where Chromium is installed; ordinary route regressions need no browser.
// A11Y_BROWSER_TESTS=true npx vitest run test/profile-native-length.test.ts
// Ephemeral loopback fixtures serve the real SSR/binder and memory stores.
// No live database, staging identity or external service is used.
describe.skipIf(process.env.A11Y_BROWSER_TESTS !== "true")(
  "native browser submission and real island binder",
  () => {
    let browser: Browser;
    const contexts: BrowserContext[] = [];
    const servers: Server[] = [];
    beforeAll(async () => {
      const { chromium } = await import("playwright");
      browser = await chromium.launch({ headless: true });
    });
    afterAll(async () => {
      await Promise.all(contexts.map((context) => context.close()));
      await browser?.close();
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve, reject) => {
              server.closeAllConnections();
              server.close((error) => (error ? reject(error) : resolve()));
            }),
        ),
      );
    });

    async function openProfile(
      javaScriptEnabled: boolean,
      opts: { leaderboardOptOut?: boolean; holdFirstWrite?: boolean } = {},
    ) {
      const fixture = await setup(opts.leaderboardOptOut ?? false);
      // Optionally keep the first write's response in flight until the test
      // releases it, so edits made during the pending save race its ack.
      let releaseFirstWrite = () => {};
      let firstWriteGate: Promise<void> | null = opts.holdFirstWrite
        ? new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          })
        : null;
      const context = await browser.newContext({ javaScriptEnabled, serviceWorkers: "block" });
      contexts.push(context);
      const writes: { method: string; status: number; body: string }[] = [];
      const assets: Record<string, { body: string; contentType: string }> = {
        "/styles.css": { body: readFileSync("public/styles.css", "utf8"), contentType: "text/css" },
        "/islands/member-profile.js": {
          body: readFileSync("public/islands/member-profile.js", "utf8"),
          contentType: "text/javascript",
        },
        "/islands/avatar.js": {
          body: readFileSync("public/islands/avatar.js", "utf8"),
          contentType: "text/javascript",
        },
      };
      let base: string;
      const server = createServer(async (request, reply) => {
        try {
          const url = new URL(request.url!, base);
          if (
            ["/theme.css", "/theme-tokens.css", "/profile-theme.css"].includes(url.pathname) ||
            url.pathname === "/fonts/display-latin-700.woff2"
          ) {
            reply.writeHead(200, {
              "content-type": url.pathname.endsWith(".woff2") ? "font/woff2" : "text/css",
            });
            reply.end(readFileSync(`public${url.pathname}`));
            return;
          }
          const asset = assets[url.pathname];
          if (asset) {
            reply.writeHead(200, { "content-type": asset.contentType });
            reply.end(asset.body);
            return;
          }
          if (url.pathname !== "/profile" && !url.pathname.startsWith("/members/")) {
            reply.writeHead(204);
            reply.end();
            return;
          }
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const input = Buffer.concat(chunks).toString("utf8");
          const headers = new Headers();
          for (const [name, value] of Object.entries(request.headers)) {
            if (value !== undefined)
              headers.set(name, Array.isArray(value) ? value.join(",") : value);
          }
          const response = await fixture.app.request(
            url.href,
            {
              method: request.method,
              headers,
              body: input || undefined,
            },
            { ...env, APP_URL: base },
          );
          let body = await response.text();
          // Model time already spent editing, without sleeping or changing the trap.
          if (response.headers.get("content-type")?.includes("text/html")) {
            body = body.replace(
              new RegExp(`(name="${PROFILE_OPENED_AT_FIELD}" value=")[^"]+`),
              (_, prefix) => prefix + String(Date.now() - 5000),
            );
          }
          if (request.method !== "GET") {
            writes.push({ method: request.method!, status: response.status, body: input });
            if (firstWriteGate) {
              const gate = firstWriteGate;
              firstWriteGate = null;
              await gate;
            }
          }
          reply.writeHead(response.status, Object.fromEntries(response.headers));
          reply.end(body);
        } catch (error) {
          console.error(error);
          reply.writeHead(500);
          reply.end("fixture error");
        }
      });
      servers.push(server);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      // A genuine synthetic cookie survives native redirects; extra Cookie headers do not.
      const separator = fixture.cookie.indexOf("=");
      await context.addCookies([
        {
          name: fixture.cookie.slice(0, separator),
          value: fixture.cookie.slice(separator + 1),
          url: base.replace("http:", "https:") + "/",
          secure: true,
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
      // Contain all page traffic to its ephemeral fixture, including redirects.
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
      );
      const page = await context.newPage();
      await page.goto(`${base}/profile`);
      return { ...fixture, page, writes, base, releaseFirstWrite };
    }

    async function enter(page: Page, name: string, value: string) {
      await page.locator(`[name="${name}"]`).focus();
      // Real user-edit input respects native maxlength, unlike assigning .value.
      await page.keyboard.insertText(value);
      expect(await page.locator(`[name="${name}"]`).inputValue()).toBe(value);
    }

    it("matches browser and native server control-refusal wording at both widths", async () => {
      const copy = "Remove control or invisible characters.";
      const bio = "I enjoy cooperative games.\u0007";
      const games = "Deep Rock Galactic\u0007";
      const screenshots = process.env.PROFILE_REFUSAL_SCREENSHOTS;
      if (screenshots) mkdirSync(screenshots, { recursive: true });
      for (const viewport of [
        { width: 1280, height: 800 },
        { width: 390, height: 844 },
      ]) {
        for (const javaScriptEnabled of [true, false]) {
          const { page, writes, save } = await openProfile(javaScriptEnabled);
          await page.setViewportSize(viewport);
          await enter(page, "bio", bio);
          await enter(page, "games_text", games);
          await page.getByTestId("profile-save").click();
          await page.getByTestId("profile-error").waitFor();
          if (screenshots) {
            await page.evaluate("document.fonts.ready");
            await page.getByTestId("profile-error").scrollIntoViewIfNeeded();
            await page.screenshot({
              path: join(
                screenshots,
                `${javaScriptEnabled ? "browser" : "server"}-${viewport.width}.png`,
              ),
            });
          }
          for (const field of ["bio", "games_text"]) {
            const input = page.locator(`[name="${field}"]`);
            const errorId = `profile-${field === "games_text" ? "games-text" : field}-error`;
            expect.soft(await page.locator(`#${errorId}`).textContent()).toBe(copy);
            expect.soft(await input.getAttribute("aria-invalid")).toBe("true");
            expect.soft(await input.inputValue()).toBe(field === "bio" ? bio : games);
          }
          expect.soft(await page.getByTestId("profile-error").textContent()).toContain(copy);
          if (javaScriptEnabled) expect(writes).toEqual([]);
          else expect(writes).toMatchObject([{ method: "POST", status: 422 }]);
          expect(save).not.toHaveBeenCalled();
        }
      }
    });

    it("JS island preserves ordered deduplication after whitespace normalization", async () => {
      const { page, writes, save } = await openProfile(true);
      const games = Array.from({ length: 20 }, (_, i) => `${i}遊🎮`);
      const games_text = ["", ...games, ` ${games[0]} `, games[19]!, " "].join("\n");
      await enter(page, "games_text", games_text);
      await page.getByTestId("profile-save").click();
      await page.getByTestId("profile-saved").waitFor();
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({ method: "PATCH", status: 200 });
      expect(JSON.parse(writes[0]!.body).games_text).toBe(games_text);
      expect(save).toHaveBeenCalledExactlyOnceWith(ID, {
        bio: null,
        games,
        timezone: null,
        leaderboardOptOut: false,
      });
    });

    // Native proof for the pending-save opt-out race: real form semantics
    // (same-name hidden fallback + checkbox, checked/defaultChecked,
    // document.activeElement, native reset) against the shipped island.
    async function optOutState(page: Page) {
      const box = page.locator("#profile-leaderboard-opt-out");
      const named = await page.locator('[name="leaderboard_opt_out"]').evaluateAll((els) =>
        (els as unknown as { type: string; value: string }[]).map((el) => ({
          type: el.type,
          value: el.value,
        })),
      );
      const { checked, defaultChecked } = await box.evaluate((el) => {
        const input = el as unknown as { checked: boolean; defaultChecked: boolean };
        return { checked: input.checked, defaultChecked: input.defaultChecked };
      });
      const formHidden = await page
        .getByTestId("profile-form")
        .evaluate((el) => (el as unknown as { hidden: boolean }).hidden);
      const activeName = await page.evaluate<string | null>(
        "document.activeElement && document.activeElement.getAttribute('name')",
      );
      const departurePrevented = await page.evaluate<boolean>(
        "(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })()",
      );
      return { named, checked, defaultChecked, activeName, formHidden, departurePrevented };
    }

    async function pendingOptOutToggle(initial: boolean) {
      const opened = await openProfile(true, {
        leaderboardOptOut: initial,
        holdFirstWrite: true,
      });
      const { page } = opened;
      const before = await optOutState(page);
      expect(before.named).toEqual([
        { type: "hidden", value: "0" },
        { type: "checkbox", value: "1" },
      ]);
      expect(before.checked).toBe(initial);
      expect(before.defaultChecked).toBe(initial);
      await enter(page, "bio", "Saved bio");
      await page.getByTestId("profile-save").click();
      // Flip the switch by keyboard while the older save is still pending,
      // then move focus to Bio before its acknowledgement arrives.
      await page.locator("#profile-leaderboard-opt-out").focus();
      await page.keyboard.press("Space");
      expect((await optOutState(page)).checked).toBe(!initial);
      await page.locator('[name="bio"]').focus();
      opened.releaseFirstWrite();
      await page.getByTestId("profile-saved").waitFor();
      return opened;
    }

    it.each([
      { label: "false-to-true", initial: false },
      { label: "true-to-false", initial: true },
    ])(
      "keeps a newer $label opt-out choice after the older save lands; Cancel restores the acknowledged choice",
      async ({ initial }) => {
        const { page, writes } = await pendingOptOutToggle(initial);
        const after = await optOutState(page);
        expect(after.checked).toBe(!initial);
        expect(after.defaultChecked).toBe(initial);
        expect(after.activeName).toBe("bio");
        expect(after.formHidden).toBe(false);
        expect(after.departurePrevented).toBe(true);
        expect(writes).toHaveLength(1);
        await page.getByTestId("profile-cancel").click();
        const reset = await optOutState(page);
        expect(reset.checked).toBe(initial);
        expect(reset.defaultChecked).toBe(initial);
        expect(reset.departurePrevented).toBe(false);
        expect(writes).toHaveLength(1);
      },
    );

    it.each([
      { label: "false-to-true", initial: false },
      { label: "true-to-false", initial: true },
    ])(
      "sends the newer $label opt-out choice only on an explicit later Save",
      async ({ initial }) => {
        const { page, writes, save } = await pendingOptOutToggle(initial);
        expect((await optOutState(page)).checked).toBe(!initial);
        expect(writes).toHaveLength(1);
        await page.getByTestId("profile-save").click();
        await expect
          .poll(() => page.getByTestId("profile-form").getAttribute("aria-busy"))
          .toBeNull();
        expect(writes).toHaveLength(2);
        expect(JSON.parse(writes[1]!.body).leaderboard_opt_out).toBe(!initial);
        expect(save).toHaveBeenLastCalledWith(
          ID,
          expect.objectContaining({ leaderboardOptOut: !initial }),
        );
        const settled = await optOutState(page);
        expect(settled.checked).toBe(!initial);
        expect(settled.defaultChecked).toBe(!initial);
        expect(settled.departurePrevented).toBe(false);
      },
    );

    for (const javaScriptEnabled of [false, true]) {
      describe(javaScriptEnabled ? "JS island" : "no-JS form", () => {
        it.each(alphabets)(
          "saves intact $name boundaries after real user input",
          async ({ text, units }) => {
            const { page, writes, save, base } = await openProfile(javaScriptEnabled);
            const bio = text(1000);
            const games = Array.from(
              { length: 20 },
              (_, i) => String(i) + text(80 - String(i).length),
            );
            const list = games.join("\n");
            const serializedList = javaScriptEnabled ? list : list.replaceAll("\n", "\r\n");
            const games_text = list + " ".repeat(1700 - [...serializedList].length);
            expect([
              ...(javaScriptEnabled ? games_text : games_text.replaceAll("\n", "\r\n")),
            ]).toHaveLength(1700);
            expect(bio.length).toBe(units);
            await enter(page, "bio", bio);
            await enter(page, "games_text", games_text);
            await page.getByTestId("profile-save").click();
            if (javaScriptEnabled) await page.getByTestId("profile-saved").waitFor();
            else await page.waitForURL(`${base}/members/${ID}`);
            expect(writes).toHaveLength(1);
            expect(writes[0]).toMatchObject({
              method: javaScriptEnabled ? "PATCH" : "POST",
              status: javaScriptEnabled ? 200 : 303,
            });
            if (javaScriptEnabled)
              expect(JSON.parse(writes[0]!.body)).toMatchObject({ bio, games_text });
            else {
              const posted = new URLSearchParams(writes[0]!.body);
              expect(posted.get("_method")).toBe("PATCH");
              expect(posted.get("bio")).toBe(bio);
              // Native form serialization normalizes textarea LF to CRLF.
              expect(posted.get("games_text")).toBe(games_text.replaceAll("\n", "\r\n"));
            }
            expect(save).toHaveBeenCalledExactlyOnceWith(ID, {
              bio,
              games,
              timezone: null,
              leaderboardOptOut: false,
            });
          },
        );

        it.each([
          {
            name: "bio",
            bio: "🎮".repeat(1001),
            games: "Halo",
            error: "Keep your bio to 1000 characters or fewer.",
            clientRejects: true,
          },
          {
            name: "raw list",
            bio: "",
            games: "🎮".repeat(80) + " ".repeat(1621),
            error: "Games list is too long.",
            clientRejects: true,
          },
          {
            name: "game name",
            bio: "",
            games: "遊🎮".repeat(40) + "遊",
            error: "Keep each game name to 80 characters or fewer.",
            clientRejects: true,
          },
          {
            name: "game count",
            bio: "",
            games: Array.from({ length: 21 }, (_, i) => `${i}🎮`).join("\n"),
            error: "Add no more than 20 games.",
            clientRejects: true,
          },
        ])(
          "reports over-limit $name and retains input without saving",
          async ({ bio, games, error, clientRejects }) => {
            const { page, writes, save } = await openProfile(javaScriptEnabled);
            await enter(page, "bio", bio);
            await enter(page, "games_text", games);
            await page.getByTestId("profile-save").click();
            await page.getByTestId("profile-error").waitFor();
            expect(await page.getByTestId("profile-error").textContent()).toContain(error);
            expect(await page.locator('[name="bio"]').inputValue()).toBe(bio);
            expect(await page.locator('[name="games_text"]').inputValue()).toBe(games);
            if (javaScriptEnabled && clientRejects) expect(writes).toEqual([]);
            else {
              expect(writes).toHaveLength(1);
              expect(writes[0]).toMatchObject({
                method: javaScriptEnabled ? "PATCH" : "POST",
                status: 422,
              });
            }
            expect(save).not.toHaveBeenCalled();
          },
        );
      });
    }
  },
);
