import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { ownerGamesFor } from "../src/games/owner-games";
import { createKitSsrRenderer } from "./helpers/kit-ssr-render";

vi.mock("../src/admin/db", () => ({ dbFor: vi.fn(async () => ({})) }));
vi.mock(import("../src/games/account-lists"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    accountGameLists: (db) => ({
      ...actual.accountGameLists(db),
      read: savedLists,
      readEditions: async () => [],
      steamApps: async () => new Map(),
    }),
  };
});
const savedLists = vi.hoisted(() => vi.fn(async () => lists([])));
const emailStatus = vi.hoisted(() => vi.fn(async () => "off"));
vi.mock(import("../src/games/alert-email"), async (original) => ({
  ...(await original()),
  alertEmailStore: () => ({ status: emailStatus }) as never,
}));

let renderer: Awaited<ReturnType<typeof createKitSsrRenderer>>;
beforeAll(async () => {
  renderer = await createKitSsrRenderer("web/src/lib/AccountGameLists.svelte");
});
afterAll(() => renderer.cleanup());

const game = (slug: string) => ({ igdbId: slug.length, slug, name: slug.toUpperCase() });
type Alert = { belowCents: number; email: boolean; discord: boolean };
function lists(wishlist: string[], alerts: Record<string, Alert> = {}, unpriced: string[] = []) {
  return {
    wishlist: wishlist.map(game),
    ignored: [game("ccc")],
    owned: { complete: true as const, games: [] },
    hidden: [],
    alerts,
    unpriced,
  };
}
const render = (alertsEnabled: boolean, ...args: Parameters<typeof lists>) =>
  renderer
    .renderPage({}, { lists: lists(...args), notSaved: false, alertsEnabled })
    .replace(/\s+/g, " ");
const forms = (html: string) => html.match(/<form[\s\S]*?<\/form>/g) ?? [];
const gameOf = (form: string) => /name="game" value="([^"]*)"/.exec(form)?.[1];
const posts = (form: string) =>
  form.startsWith('<form method="post" action="/account/games"') ? gameOf(form) : null;

it("shows no alert control while the alert flag is off", () => {
  const html = render(false, ["a"], { a: { belowCents: 999, email: false, discord: true } });
  expect(html).not.toContain('name="alert"');
  expect(html).not.toContain("Discord DM");
});

it("offers a Discord-only alert on each wishlist game, never on ignored games", () => {
  const html = render(true, ["a", "bb"]);
  const alertForms = forms(html).filter((f) => f.includes('name="alert"'));
  expect(alertForms.map(posts)).toEqual(["a", "bb"]);
  for (const form of alertForms) {
    const name = gameOf(form)?.toUpperCase();
    expect(form).toContain('name="channel" value="discord"');
    expect(form).not.toContain('value="email"');
    expect(form).toContain(`aria-label="Discord DM at or below US$ for ${name}"`);
    expect(form).toContain(`aria-label="Save alert for ${name}"`);
  }
  expect(html).not.toContain("alert for CCC");
  expect(html).toContain("Price alerts go by Discord DM only.");
  expect(html).not.toContain("Turn off alert");
});

it("offers email enrollment and withdrawal without exposing the address", () => {
  const profile = (status: "off" | "pending" | "confirmed", enabled = true, notSaved = false) =>
    renderer.renderPage(
      {},
      {
        lists: lists(["a"], { a: { belowCents: 500, email: true, discord: true } }),
        alertsEnabled: true,
        emailEnabled: enabled,
        emailStatus: status,
        notSaved,
      },
    );
  expect(profile("off")).toContain('type="email" name="email" autocomplete="email"');
  expect(profile("off", false)).not.toContain('name="email"');
  const pending = profile("pending", true, true);
  expect(pending).toContain("Waiting for email confirmation.");
  expect(pending).toContain("That change could not be saved.");
  expect(pending).toContain("Send another confirmation email");
  expect(pending).not.toContain('name="channel" value="email"');
  const confirmed = profile("confirmed");
  expect(confirmed).not.toContain('type="email"');
  expect(confirmed).toContain('name="channel" value="email" checked');
  expect(confirmed).toContain("Email when the US Steam price is $5.00 or less.");
  const paused = profile("confirmed", false);
  expect(paused).toContain('name="email" value="off"');
  expect(paused).not.toContain('name="channel" value="email"');
});

it("caps the browser pattern at the $1000 server limit", () => {
  const pattern = /pattern="([^"]*)"/.exec(render(true, ["a"]))?.[1] ?? "";
  const accepts = (v: string) => new RegExp(`^(?:${pattern})$`, "v").test(v);
  for (const ok of ["0", "9.9", "999.99", "1000", "1000.00"]) expect(accepts(ok)).toBe(true);
  for (const bad of ["1000.01", "1001", "9999", "1.999", "", "-1"])
    expect(accepts(bad)).toBe(false);
});

it("shows saved alerts, labels a stored email channel, and clears per game", () => {
  const html = render(true, ["a", "bb"], {
    a: { belowCents: 1999, email: false, discord: true },
    bb: { belowCents: 500, email: true, discord: false },
  });
  expect(html).toContain("Discord DM when the US Steam price is $19.99 or less.");
  expect(html).toMatch(/name="alert"[^>]*value="19\.99"/);
  expect(html).toContain("No Discord price alert.");
  expect(html).toContain(
    "Email delivery is paused. Saving a Discord alert replaces the email selection.",
  );
  const off = forms(html).filter((f) => f.includes('name="alert" value="off"'));
  expect(off.map(posts)).toEqual(["a", "bb"]);
  expect(off[0]).toContain('aria-label="Turn off alert for A"');
});

it("offers no save on a game without a Steam listing, but keeps an alert clearable", () => {
  const html = render(true, ["a"], { a: { belowCents: 100, email: false, discord: true } }, ["a"]);
  expect(html.split("Price alerts require a linked Steam listing.")).toHaveLength(3);
  const alertForms = forms(html).filter((f) => f.includes('name="alert"'));
  expect(alertForms).toHaveLength(1);
  expect(alertForms[0]).toContain('name="alert" value="off"');
});

it("reads no inherited alert for a slug such as constructor", () => {
  const html = render(true, ["constructor"]);
  expect(html).toContain("No Discord price alert.");
  expect(html).not.toContain("Turn off alert");
});

describe("ownerGamesFor", () => {
  const flags = {
    ACCOUNT_GAME_LISTS_ENABLED: "true",
    IGDB_GAMES_ENABLED: "true",
    STEAM_LINKING_ENABLED: "true",
  };
  const url = new URL("https://togetherweown.com/profile");
  it("passes the alert flag through to the profile", async () => {
    const off = await ownerGamesFor(flags as unknown as Env, "1", url);
    expect(off?.alertsEnabled).toBe(false);
    const on = { ...flags, ACCOUNT_PRICE_ALERTS_ENABLED: "true" } as unknown as Env;
    expect((await ownerGamesFor(on, "1", url))?.alertsEnabled).toBe(true);
    const listsOff = { ...on, ACCOUNT_GAME_LISTS_ENABLED: "false" } as Env;
    expect(await ownerGamesFor(listsOff, "1", url)).toBeUndefined();
  });

  it("changes the profile version when a price alert is cancelled or edited elsewhere", async () => {
    const version = async (alerts: Record<string, Alert>) => {
      savedLists.mockResolvedValueOnce(lists(["a"], alerts));
      return (await ownerGamesFor(flags as unknown as Env, "1", url))?.version;
    };
    const alert = { belowCents: 2000, email: true, discord: true };
    const shown = await version({ a: alert });
    expect(await version({ a: alert })).toBe(shown);
    expect(await version({})).not.toBe(shown);
    expect(await version({ a: { ...alert, belowCents: 1500 } })).not.toBe(shown);
    expect(await version({ a: { ...alert, email: false } })).not.toBe(shown);
  });

  async function version(status: string, member = "1") {
    emailStatus.mockResolvedValueOnce(status);
    return (await ownerGamesFor(flags as unknown as Env, member, url))?.version;
  }

  it("changes the profile version when the alert email address is confirmed or removed elsewhere", async () => {
    const pending = await version("pending");
    expect(await version("pending")).toBe(pending);
    const confirmed = await version("confirmed");
    expect(confirmed).not.toBe(pending);
    expect(await version("off")).not.toBe(confirmed);
  });

  it.each([
    ["bio", "draft", "confirmed", "off"],
    ["alert", "19.95", "pending", "confirmed"],
  ] as const)(
    "keeps an unfinished %s usable across email changes until the next clean focus",
    async (field, draft, from, to) => {
      const input = () => ({ value: "", defaultValue: "" });
      const alert = input();
      const elements = { bio: input(), games_text: input(), timezone: input() };
      const form = Object.assign(new EventTarget(), { elements });
      const profile = {
        hidden: true,
        dataset: { profileVersion: await version(from) },
        querySelectorAll: (selector: string) => (selector === '[name="alert"]' ? [alert] : []),
      };
      const root = {
        closest: () => profile,
        getAttribute: () => null,
        querySelector: (selector: string) => (selector === "form" ? form : null),
      };
      const window = new EventTarget();
      const document = Object.assign(new EventTarget(), {
        querySelector: (selector: string) =>
          selector === '[data-island="member-profile"]' ? root : null,
      });
      const reload = vi.fn();
      const fetch = vi.fn();
      runInNewContext(readFileSync("assets/islands/member-profile.js", "utf8"), {
        document,
        window,
        location: { reload },
        fetch,
        AbortController,
      });
      async function focus(status: string, member = "1") {
        const current = await version(status, member);
        fetch.mockResolvedValueOnce(
          new Response(null, { headers: { "x-two-profile-version": current! } }),
        );
        window.dispatchEvent(new Event("focus"));
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await focus(from);
      expect(profile.hidden).toBe(false);
      const edited = field === "bio" ? elements.bio : alert;
      edited.value = draft;
      await focus(to);
      await focus(to);
      expect(reload).not.toHaveBeenCalled();
      expect(profile.hidden).toBe(false);
      expect(edited.value).toBe(draft);
      edited.value = edited.defaultValue;
      await focus(to);
      expect(reload).toHaveBeenCalledOnce();
      edited.value = draft;
      await focus(to, "2");
      expect(profile.hidden).toBe(true);
      expect(reload).toHaveBeenCalledTimes(2);
    },
  );

  it("only offers enrollment with email configured and keeps withdrawal available without it", async () => {
    const disabled = { ...flags, ACCOUNT_PRICE_ALERTS_ENABLED: "true" } as Env;
    const enabled = {
      ...disabled,
      ACCOUNT_GAME_RETENTION_ENABLED: "true",
      ALERT_STOP_SECRET: "s".repeat(32),
      PRICE_ALERT_MAILER: {},
    } as Env;
    emailStatus.mockResolvedValueOnce("confirmed").mockResolvedValueOnce("unavailable");
    expect(await ownerGamesFor(disabled, "1", url)).toMatchObject({
      emailEnabled: false,
      emailStatus: "confirmed",
    });
    expect(await ownerGamesFor(enabled, "1", url)).toMatchObject({
      emailEnabled: false,
      emailStatus: "off",
    });
    expect(await ownerGamesFor(enabled, "1", url)).toMatchObject({ emailEnabled: true });
  });
});
