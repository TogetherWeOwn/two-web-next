import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { jsx } from "hono/jsx";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PROFILE_COPY,
  PROFILE_EMPTY_COPY,
  PROFILE_NEW_MEMBER_CTA_TESTID,
  PROFILE_NEW_MEMBER_TESTID,
  PROFILE_PENDING_TESTID,
} from "../src/islands/contracts";
import { ProfilePage } from "../src/profiles/pages";

const binder = readFileSync("public/islands/member-profile.js", "utf8");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

type ResponseFixture = {
  ok: boolean;
  status: number;
  type?: string;
  json?: () => Promise<unknown>;
};
const success = () => ({
  ok: true,
  status: 200,
  json: async () => ({ saved: true, message: "Profile saved." }),
});
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

class Element {
  children: Element[] = [];
  parentNode: Element | null = null;
  attributes: Record<string, string> = {};
  listeners: Record<
    string,
    ((event: {
      preventDefault: () => void;
      button?: number;
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
    }) => void)[]
  > = {};
  hidden = false;
  href = "";
  value = "";
  defaultValue = "";
  private text = "";
  constructor(
    readonly tag: string,
    readonly document: { activeElement: Element | null },
  ) {}
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  setAttribute(key: string, value: string) {
    this.attributes[key] = value;
  }
  getAttribute(key: string) {
    return this.attributes[key] ?? null;
  }
  removeAttribute(key: string) {
    delete this.attributes[key];
  }
  appendChild(child: Element) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child: Element, before: Element) {
    child.parentNode = this;
    this.children.splice(this.children.indexOf(before), 0, child);
  }
  after(node: Element) {
    const parent = this.parentNode!;
    node.parentNode = parent;
    parent.children.splice(parent.children.indexOf(this) + 1, 0, node);
  }
  scrolls: unknown[] = [];
  scrollIntoView(options: unknown) {
    this.scrolls.push(options);
  }
  remove() {
    if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  focus() {
    this.document.activeElement = this;
  }
  addEventListener(
    type: string,
    listener: (event: {
      preventDefault: () => void;
      button?: number;
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
    }) => void,
  ) {
    (this.listeners[type] ??= []).push(listener);
  }
  dispatch(
    type: string,
    details: Partial<{
      button: number;
      ctrlKey: boolean;
      metaKey: boolean;
      shiftKey: boolean;
      altKey: boolean;
    }> = {},
  ) {
    const event = Object.assign({ preventDefault: vi.fn() }, details);
    this.listeners[type]?.forEach((listener) => listener(event));
    return event;
  }
  querySelectorAll(selector: string): Element[] {
    const attr = selector.match(/^\[([^=\^]+)(\^?=)["']([^"']*)["']\]$/);
    return this.children.flatMap((child) => {
      const matches = attr
        ? attr[2] === "^="
          ? child.getAttribute(attr[1]!)?.startsWith(attr[3]!)
          : child.getAttribute(attr[1]!) === attr[3]
        : child.tag === selector;
      return [...(matches ? [child] : []), ...child.querySelectorAll(selector)];
    });
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function fixture(search = "", profile?: { hidden: boolean; dataset: { profileVersion: string } }) {
  const document = {
    addEventListener: vi.fn(),
    activeElement: null as Element | null,
    createElement: (tag: string): Element => new Element(tag, document),
    createTextNode: (text: string): Element => {
      const node = new Element("#text", document);
      node.textContent = text;
      return node;
    },
    querySelector: (selector: string): Element | null => page.querySelector(selector),
  };
  const page = document.createElement("main");
  const node = (parent: Element, tag: string, testid?: string, text?: string) => {
    const el = document.createElement(tag);
    if (testid) el.setAttribute("data-testid", testid);
    if (text) el.textContent = text;
    return parent.appendChild(el);
  };
  const name = node(page, "h1", "profile-name", "Fixture member");
  const bio = node(page, "p", "profile-bio", "Original bio");
  const games = node(page, "div", "profile-games");
  node(games, "ul").appendChild(document.createTextNode("Chess"));
  const timezone = node(page, "p", "profile-timezone", "Timezone: UTC");
  const newMember = node(page, "section", "profile-new-member");
  newMember.hidden = true;
  const cta = node(newMember, "a", "profile-new-member-cta", "Add profile details");
  const identityActions = node(page, "div", "profile-identity-actions");
  const identityEdit = node(identityActions, "a");
  identityEdit.setAttribute("href", "#edit-heading");
  const root = node(page, "section", "profile-edit");
  if (profile) Object.assign(root, { closest: () => profile });
  root.setAttribute("data-island", "member-profile");
  root.setAttribute("data-member-id", "100000000000000001");
  const heading = node(root, "h2");
  heading.setAttribute("id", "edit-heading");
  const editControl = node(root, "div", "profile-edit-control");
  editControl.hidden = true;
  const edit = node(editControl, "button", "profile-edit-again", "Edit your profile");
  const form = Object.assign(node(root, "form", "profile-form"), {
    elements: Object.fromEntries(
      Object.entries({
        bio: "Original bio",
        games_text: "Chess",
        timezone: "UTC",
        website: "",
        formOpenedAt: "1800000000000",
        _method: "PATCH",
      }).map(([key, value]) => {
        const field = node(
          root.querySelector("form")!,
          key === "bio" || key === "games_text" ? "textarea" : "input",
        );
        field.value = field.defaultValue = value;
        return [key, field];
      }),
    ) as Record<string, Element>,
  });
  const requests: ReturnType<typeof deferred<ResponseFixture>>[] = [];
  const fetch = vi.fn(() => {
    const request = deferred<ResponseFixture>();
    requests.push(request);
    return request.promise;
  });
  const timers: (() => void)[] = [];
  const window = new EventTarget();
  runInNewContext(binder, {
    AbortController: profile ? AbortController : undefined,
    document,
    window,
    fetch,
    location: { pathname: "/members/100000000000000001", search },
    setTimeout: (callback: () => void) => timers.push(callback),
    Intl,
  });
  const enter = (values: Partial<Record<"bio" | "games_text" | "timezone", string>>) => {
    for (const [key, value] of Object.entries(values)) form.elements[key]!.value = value;
  };
  const cancel = () => {
    form.dispatch("reset");
    Object.values(form.elements).forEach((field) => {
      field.value = field.defaultValue;
    });
    timers.splice(0).forEach((callback) => callback());
  };
  const notice = (id: string) => root.querySelector(`[data-testid="${id}"]`);
  const departure = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event;
  };
  return {
    document,
    window,
    root,
    name,
    heading,
    bio,
    games,
    timezone,
    newMember,
    cta,
    identityEdit,
    form,
    edit,
    editControl,
    departure,
    fetch,
    requests,
    enter,
    cancel,
    runTimers: () => timers.splice(0).forEach((callback) => callback()),
    notice,
  };
}

describe("shipped member-profile edit lifecycle", () => {
  it.each([false, true])(
    "covers a dirty profile before sign-out navigation even if cancelled (pending check: %s)",
    async (pending) => {
      const profile = { hidden: true, dataset: { profileVersion: "current" } };
      const f = fixture("", profile);
      const match = new Response(null, { headers: { "x-two-profile-version": "current" } });
      f.window.dispatchEvent(new Event("pageshow"));
      f.requests[0]!.resolve(match);
      await flush();
      expect(profile.hidden).toBe(false);
      f.enter({ bio: "Unsaved" });

      const logout = f.document.createElement("form");
      const assign = vi.fn(() => ({
        covered: profile.hidden,
        cancelled: f.departure().defaultPrevented,
      }));
      const confirmed = deferred<Response>();
      runInNewContext(readFileSync("public/islands/auth-status.js", "utf8"), {
        window: f.window,
        document: { ...f.document, querySelector: () => logout },
        location: { assign },
        fetch: () => confirmed.promise,
        setTimeout: vi.fn(),
        clearTimeout: vi.fn(),
        CustomEvent,
      });
      logout.dispatch("submit");
      expect(profile.hidden).toBe(false);
      if (pending) f.window.dispatchEvent(new Event("focus"));
      confirmed.resolve(new Response(null, { status: 303 }));
      await flush();
      expect(assign).toHaveBeenCalledWith("/");
      expect(assign).toHaveReturnedWith({ covered: true, cancelled: true });

      if (pending) f.requests[1]!.resolve(match);
      await flush();
      expect(profile.hidden).toBe(true);
      f.window.dispatchEvent(new Event("focus"));
      f.requests.at(-1)!.resolve(match);
      await flush();
      expect(profile.hidden).toBe(true);
      expect(f.form.elements.bio!.value).toBe("Unsaved");
      expect(f.departure().defaultPrevented).toBe(true);
    },
  );

  describe("a sign-out reply after the 10 second deadline", () => {
    const matching = () => new Response(null, { headers: { "x-two-profile-version": "current" } });
    const confirmed = () => new Response(null, { status: 303 });

    async function timedOutSignOut() {
      const profile = { hidden: true, dataset: { profileVersion: "current" } };
      const f = fixture("", profile);
      f.window.dispatchEvent(new Event("pageshow"));
      f.requests[0]!.resolve(matching());
      await flush();
      f.enter({ bio: "Unsaved" });

      const logout = f.document.createElement("form");
      const button = Object.assign(f.document.createElement("button"), { disabled: false });
      button.setAttribute("type", "submit");
      logout.appendChild(button);
      const attempts: ReturnType<typeof deferred<Response>>[] = [];
      const deadlines: (() => void)[] = [];
      const assign = vi.fn();
      const tellOtherTabs = vi.fn();
      runInNewContext(readFileSync("public/islands/auth-status.js", "utf8"), {
        window: f.window,
        document: { ...f.document, querySelector: () => logout },
        location: { assign },
        localStorage: { setItem: tellOtherTabs },
        fetch: () => {
          const attempt = deferred<Response>();
          attempts.push(attempt);
          return attempt.promise;
        },
        setTimeout: (callback: () => void, ms: number) => ms === 10_000 && deadlines.push(callback),
        clearTimeout: vi.fn(),
        CustomEvent,
      });
      const alert = () =>
        logout.querySelector('[role="alert"]')?.getAttribute("data-testid") ?? null;
      logout.dispatch("submit");
      deadlines[0]!();
      expect([profile.hidden, alert(), button.disabled]).toEqual([
        false,
        "logout-unconfirmed",
        false,
      ]);
      return { ...f, profile, logout, button, attempts, alert, assign, tellOtherTabs };
    }

    it("hides private details once confirmed, without leaving the page or losing the draft", async () => {
      const f = await timedOutSignOut();
      f.attempts[0]!.resolve(confirmed());
      await flush();
      expect(f.profile.hidden).toBe(true);
      f.requests.at(-1)!.resolve({ ok: false, status: 0, type: "opaqueredirect" });
      await flush();
      expect(f.profile.hidden).toBe(true);
      expect(f.assign).not.toHaveBeenCalled();
      // Other windows hear one profile recheck carrying only the time, never an auth recheck.
      expect(f.tellOtherTabs.mock.calls).toEqual([
        ["two:profile-recheck", expect.stringMatching(/^\d+$/)],
      ]);
      expect(f.form.elements.bio!.value).toBe("Unsaved");
      expect(f.departure().defaultPrevented).toBe(true);
    });

    it.each(["refused", "failed"])("keeps the profile and retry when it %s", async (outcome) => {
      const f = await timedOutSignOut();
      if (outcome === "refused") f.attempts[0]!.resolve(new Response(null, { status: 503 }));
      else f.attempts[0]!.reject(new Error("offline"));
      await flush();
      expect([f.profile.hidden, f.alert(), f.button.disabled]).toEqual([
        false,
        "logout-unconfirmed",
        false,
      ]);

      f.logout.dispatch("submit");
      f.attempts[1]!.resolve(confirmed());
      await flush();
      expect(f.profile.hidden).toBe(true);
      expect(f.assign).toHaveBeenCalledWith("/");
      expect(f.tellOtherTabs).toHaveBeenCalledOnce();
    });

    it("hides private details when an earlier attempt is confirmed during a later one", async () => {
      const f = await timedOutSignOut();
      f.logout.dispatch("submit");
      f.attempts[0]!.resolve(confirmed());
      await flush();
      expect([f.profile.hidden, f.button.disabled]).toEqual([true, true]);
      f.requests.at(-1)!.resolve({ ok: false, status: 0, type: "opaqueredirect" });
      f.attempts[1]!.resolve(new Response(null, { status: 503 }));
      await flush();
      expect([f.profile.hidden, f.alert(), f.button.disabled]).toEqual([
        true,
        "logout-error",
        false,
      ]);
    });

    it("keeps a newer sign-in by the same member and its draft", async () => {
      const f = await timedOutSignOut();
      f.attempts[0]!.resolve(confirmed());
      await flush();
      expect(f.profile.hidden).toBe(true);
      f.requests.at(-1)!.resolve(matching());
      await flush();
      expect(f.profile.hidden).toBe(false);
      expect(f.form.elements.bio!.value).toBe("Unsaved");
    });
  });

  describe.each(["broadcast", "storage"])(
    "a second visible window when the first signs out late (%s)",
    (path) => {
      const matching = () =>
        new Response(null, { headers: { "x-two-profile-version": "current" } });
      const windows: EventTarget[] = [];
      afterEach(() => {
        for (const window of windows.splice(0)) window.dispatchEvent(new Event("pagehide"));
      });

      async function open() {
        const profile = { hidden: true, dataset: { profileVersion: "current" } };
        const f = fixture("", profile);
        const logout = f.document.createElement("form");
        const replies: ReturnType<typeof deferred<Response>>[] = [];
        const sent: string[] = [];
        const deadlines: (() => void)[] = [];
        const navigate = vi.fn();
        const stored: string[] = [];
        runInNewContext(readFileSync("public/islands/auth-status.js", "utf8"), {
          window: f.window,
          document: { ...f.document, querySelector: () => logout },
          location: { assign: navigate, reload: navigate, pathname: "/profile", search: "" },
          BroadcastChannel: path === "broadcast" ? BroadcastChannel : undefined,
          localStorage: {
            setItem(key: string, newValue: string) {
              stored.push(key);
              for (const other of windows)
                if (other !== f.window)
                  other.dispatchEvent(Object.assign(new Event("storage"), { key, newValue }));
            },
          },
          fetch: (url: string) => {
            sent.push(url);
            const reply = deferred<Response>();
            replies.push(reply);
            return reply.promise;
          },
          setTimeout: (callback: () => void, ms: number) => {
            if (ms === 10_000) deadlines.push(callback);
            else setTimeout(callback, 0);
            return 1;
          },
          clearTimeout: vi.fn(),
          AbortController,
          CustomEvent,
        });
        windows.push(f.window);
        f.window.dispatchEvent(new Event("pageshow"));
        f.requests[0]!.resolve(matching());
        await flush();
        f.enter({ bio: "Unsaved" });
        expect(profile.hidden).toBe(false);
        return { ...f, profile, logout, replies, sent, deadlines, navigate, stored };
      }
      async function timedOut() {
        const [first, second] = [await open(), await open()];
        first.logout.dispatch("submit");
        first.deadlines[0]!();
        return { first, second };
      }
      // Real channels deliver after a few turns, so give an unwanted message time to arrive.
      const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

      it("hides the profile there without focus, a session check or navigation", async () => {
        const { first, second } = await timedOut();
        first.replies[0]!.resolve(new Response(null, { status: 303 }));
        await settle();
        expect([first.profile.hidden, second.profile.hidden]).toEqual([true, true]);
        second.requests.at(-1)!.resolve({ ok: false, status: 0, type: "opaqueredirect" });
        await settle();
        expect(second.profile.hidden).toBe(true);
        expect(second.form.elements.bio!.value).toBe("Unsaved");
        expect(second.sent).toEqual([]);
        expect(first.stored).not.toContain("two:auth-recheck");
        for (const window of [first, second]) expect(window.navigate).not.toHaveBeenCalled();
      });

      it("shows the profile and draft again there after a newer sign-in", async () => {
        const { first, second } = await timedOut();
        first.replies[0]!.resolve(new Response(null, { status: 303 }));
        await settle();
        expect(second.profile.hidden).toBe(true);
        second.requests.at(-1)!.resolve(matching());
        await settle();
        expect(second.profile.hidden).toBe(false);
        expect(second.form.elements.bio!.value).toBe("Unsaved");
      });

      it.each(["refused", "failed"])(
        "leaves the profile there alone when it %s",
        async (outcome) => {
          const { first, second } = await timedOut();
          if (outcome === "refused") first.replies[0]!.resolve(new Response(null, { status: 503 }));
          else first.replies[0]!.reject(new Error("offline"));
          await settle();
          expect([first.profile.hidden, second.profile.hidden]).toEqual([false, false]);
          expect(second.requests).toHaveLength(1);

          first.logout.dispatch("submit");
          first.replies[1]!.resolve(new Response(null, { status: 303 }));
          await settle();
          expect(first.navigate).toHaveBeenCalledWith("/");
          expect(second.profile.hidden).toBe(true);
          expect(second.sent).toEqual(["/auth/status"]);
        },
      );
    },
  );

  it("only reveals the owner and games for the latest matching profile check", async () => {
    const profile = { hidden: true, dataset: { profileVersion: "original" } };
    const root = { closest: () => profile, querySelector: () => null };
    const window = new EventTarget();
    const document = Object.assign(new EventTarget(), { querySelector: () => root });
    const location = { reload: vi.fn() };
    const pending = deferred<Response>();
    const reply = (version: string) =>
      new Response(null, { headers: { "x-two-profile-version": version } });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(reply("original"))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(reply("different owner or edition"));
    runInNewContext(binder, { window, document, location, fetch, AbortController });

    window.dispatchEvent(new Event("pageshow"));
    await flush();
    expect(profile.hidden).toBe(false);
    window.dispatchEvent(new Event("pagehide"));
    expect(profile.hidden).toBe(true);
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("two:auth-recheck"));
    await flush();
    pending.resolve(reply("original"));
    await flush();
    expect(profile.hidden).toBe(true);
    expect(location.reload).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(profile.hidden).toBe(true);
    expect(location.reload).toHaveBeenCalledOnce();
  });

  it.each(["#account-games", "#saved-games", "#missing", ""])(
    "goes to the section the address names once the profile first shows (%s)",
    async (hash) => {
      const profile = { hidden: true, dataset: { profileVersion: "current" } };
      const root = { closest: () => profile, querySelector: () => null };
      const window = new EventTarget();
      const shownWhenScrolled: [string, boolean][] = [];
      const document = Object.assign(new EventTarget(), {
        querySelector: () => root,
        getElementById: (id: string) =>
          ["account-games", "saved-games"].includes(id)
            ? { scrollIntoView: () => shownWhenScrolled.push([id, !profile.hidden]) }
            : null,
      });
      const fetch = vi.fn(
        async () => new Response(null, { headers: { "x-two-profile-version": "current" } }),
      );
      runInNewContext(binder, { window, document, location: { hash }, fetch, AbortController });
      for (const event of ["pageshow", "focus"]) {
        window.dispatchEvent(new Event(event));
        await flush();
        expect(profile.hidden).toBe(false);
      }
      expect(shownWhenScrolled).toEqual(hash.endsWith("-games") ? [[hash.slice(1), true]] : []);
    },
  );

  it("warns only while the profile differs from its accepted baseline", async () => {
    const f = fixture();
    expect(f.departure().defaultPrevented).toBe(false);

    f.enter({ bio: "Unsaved bio" });
    expect(f.departure().defaultPrevented).toBe(true);
    f.cancel();
    expect(f.departure().defaultPrevented).toBe(false);

    f.enter({ games_text: "Go alone" });
    expect(f.departure().defaultPrevented).toBe(true);
    f.cancel();
    expect(f.departure().defaultPrevented).toBe(false);

    f.enter({ timezone: "Europe/Paris" });
    expect(f.departure().defaultPrevented).toBe(true);
    f.cancel();
    expect(f.departure().defaultPrevented).toBe(false);

    f.enter({ bio: "Saved bio" });
    f.form.dispatch("submit");
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.departure().defaultPrevented).toBe(false);

    f.enter({ bio: "Newer draft" });
    f.form.dispatch("submit");
    f.enter({ bio: "Typed while saving" });
    f.requests[1]!.resolve(success());
    await flush();
    expect(f.form.elements.bio!.value).toBe("Typed while saving");
    expect(f.departure().defaultPrevented).toBe(true);
  });

  it("does not warn after the member moves on during a save that normalised untouched fields", async () => {
    const f = fixture();
    f.enter({ bio: "Saved bio ", games_text: "Go\nChess\n" });
    f.form.dispatch("submit");
    f.form.elements.timezone!.focus();
    f.form.dispatch("focusin");
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.form.elements.bio!.value).toBe("Saved bio");
    expect(f.form.elements.games_text!.value).toBe("Go\nChess");
    expect(f.document.activeElement).toBe(f.form.elements.timezone);
    expect(f.departure().defaultPrevented).toBe(false);
  });

  it("keeps the focused field's raw text and caret, and does not warn about its normalised saved text", async () => {
    const f = fixture();
    f.enter({ bio: "Saved bio " });
    f.form.elements.bio!.focus();
    f.form.dispatch("submit");
    f.form.dispatch("pointerdown");
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.form.elements.bio!.value).toBe("Saved bio ");
    expect(f.form.elements.bio!.defaultValue).toBe("Saved bio");
    expect(f.document.activeElement).toBe(f.form.elements.bio);
    expect(f.departure().defaultPrevented).toBe(false);
  });

  it("still warns about a draft typed during the save and normalises the untouched fields", async () => {
    const f = fixture();
    f.enter({ bio: "Saved bio ", games_text: "Go\nChess\n" });
    f.form.dispatch("submit");
    f.form.elements.bio!.focus();
    f.form.dispatch("input");
    f.enter({ bio: "Newer draft" });
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.form.elements.bio!.value).toBe("Newer draft");
    expect(f.form.elements.games_text!.value).toBe("Go\nChess");
    expect(f.departure().defaultPrevented).toBe(true);
  });

  it("settles an uninterrupted save of normalisable text with no departure warning", async () => {
    const f = fixture();
    f.enter({ bio: "Saved bio ", games_text: "Go\nChess\n" });
    f.form.dispatch("submit");
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.form.elements.bio!.value).toBe("Saved bio");
    expect(f.form.elements.games_text!.value).toBe("Go\nChess");
    expect(f.departure().defaultPrevented).toBe(false);
  });

  it("keeps failed drafts protected except when following recovery, then reset restores protection", async () => {
    const f = fixture();
    f.enter({ bio: "Keep this draft" });
    f.form.dispatch("submit");
    f.requests[0]!.resolve({ ok: false, status: 401 });
    await flush();
    expect(f.form.elements.bio!.value).toBe("Keep this draft");
    expect(f.departure().defaultPrevented).toBe(true);
    const recoveryLink = f
      .notice("profile-session-expired")
      ?.querySelector('[data-testid="profile-recovery-link"]');
    expect(recoveryLink?.href).toContain("/auth/recover?next=");
    for (const link of f.notice("profile-session-expired")!.querySelector("p")!.children)
      link.dispatch("click", { button: 0 });
    expect(f.departure().defaultPrevented).toBe(true);
    recoveryLink?.dispatch("click", { button: 1 });
    expect(f.departure().defaultPrevented).toBe(true);
    recoveryLink?.dispatch("click", { button: 0, ctrlKey: true });
    expect(f.departure().defaultPrevented).toBe(true);
    recoveryLink?.dispatch("click", { button: 0 });
    f.runTimers();
    expect(f.departure().defaultPrevented).toBe(true);
    recoveryLink?.dispatch("click", { button: 0 });
    expect(f.departure().defaultPrevented).toBe(false);
    expect(f.departure().defaultPrevented).toBe(true);

    f.cancel();
    f.enter({ bio: "New draft after reset" });
    expect(f.departure().defaultPrevented).toBe(true);
  });

  it("reopens the collapsed editor from the Kit identity Edit shortcut", async () => {
    const f = fixture();
    expect(f.identityEdit.dispatch("click", { button: 0 }).preventDefault).not.toHaveBeenCalled();
    f.enter({ bio: "Saved from Kit" });
    f.form.dispatch("submit");
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.form.hidden).toBe(true);
    expect(
      f.identityEdit.dispatch("click", { button: 0, ctrlKey: true }).preventDefault,
    ).not.toHaveBeenCalled();
    expect(f.form.hidden).toBe(true);
    expect(f.identityEdit.dispatch("click", { button: 0 }).preventDefault).toHaveBeenCalledOnce();
    expect(f.form.hidden).toBe(false);
    expect(f.editControl.hidden).toBe(true);
    expect(f.document.activeElement).toBe(f.heading);
    expect(f.fetch).toHaveBeenCalledOnce();
  });

  it("supports two saves, re-edit and cancel to the latest accepted values without reloading", async () => {
    const f = fixture();
    f.enter({ bio: "First bio", games_text: "Go\nChess", timezone: "Europe/London" });
    expect(f.form.dispatch("submit").preventDefault).toHaveBeenCalledOnce();
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.form.hidden).toBe(true);
    expect(f.editControl.hidden).toBe(false);
    expect(f.bio.textContent).toBe("First bio");
    expect(f.games.querySelectorAll("li").map((li) => li.textContent)).toEqual(["Go", "Chess"]);
    expect(f.timezone.textContent).toBe("Timezone: Europe/London");
    expect(f.document.activeElement).toBe(f.notice("profile-saved"));
    f.edit.dispatch("click");
    expect(f.form.hidden).toBe(false);
    expect(f.editControl.hidden).toBe(true);
    expect(f.notice("profile-saved")).toBeNull();
    expect(f.document.activeElement).toBe(f.heading);
    f.enter({ bio: "Second bio", games_text: "  Go  \nGo\n\nChess ", timezone: "" });
    f.form.dispatch("submit");
    f.requests[1]!.resolve(success());
    await flush();
    expect(f.bio.textContent).toBe("Second bio");
    expect(f.games.querySelectorAll("li").map((li) => li.textContent)).toEqual(["Go", "Chess"]);
    expect(f.timezone.hidden).toBe(false);
    expect(f.timezone.textContent).toBe("Timezone: Add yours so people know when you are around.");
    f.edit.dispatch("click");
    f.enter({ bio: "Discard me", games_text: "Other", timezone: "Asia/Tokyo" });
    f.cancel();
    expect(f.form.elements.bio!.value).toBe("Second bio");
    expect(f.form.elements.games_text!.value).toBe("Go\nChess");
    expect(f.form.elements.timezone!.value).toBe("");
    expect(f.form.hidden).toBe(false);
    expect(f.document.activeElement).toBe(f.name);
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.bio.textContent).toBe("Second bio");
  });

  it.each(["success", "validation", "server", "network"] as const)(
    "ignores late %s after cancelling a pending save",
    async (outcome) => {
      const f = fixture();
      f.enter({ bio: "Cancelled write" });
      f.form.dispatch("submit");
      f.cancel();
      expect(f.form.elements.bio!.value).toBe("Original bio");
      if (outcome === "network") f.requests[0]!.reject(new Error("offline"));
      else
        f.requests[0]!.resolve(
          outcome === "success"
            ? success()
            : {
                ok: false,
                status: outcome === "validation" ? 422 : 500,
                json: async () => ({ errors: { bio: "Rejected" } }),
              },
        );
      await flush();
      expect(f.form.hidden).toBe(false);
      expect(f.bio.textContent).toBe("Original bio");
      expect(f.editControl.hidden).toBe(true);
      for (const id of ["profile-saved", "profile-error", "profile-save-failed"])
        expect(f.notice(id)).toBeNull();
      expect(f.document.activeElement).toBe(f.name);
      expect(f.fetch).toHaveBeenCalledOnce();
    },
  );

  it.each(["success", "network"] as const)(
    "keeps a cancelled %s write pending: newer save waits, then is sent deliberately",
    async (outcome) => {
      const f = fixture();
      f.enter({ bio: "Old write" });
      f.form.dispatch("submit");
      f.cancel();
      f.enter({ bio: "New write" });
      f.form.dispatch("submit");
      f.form.dispatch("submit");
      expect(f.fetch).toHaveBeenCalledOnce();
      if (outcome === "network") f.requests[0]!.reject(new Error("offline"));
      else f.requests[0]!.resolve(success());
      await flush();
      expect(f.form.elements.bio!.value).toBe("New write");
      expect(f.form.hidden).toBe(false);
      for (const id of ["profile-saved", "profile-error", "profile-save-failed"])
        expect(f.notice(id)).toBeNull();
      f.form.dispatch("submit");
      expect(f.fetch).toHaveBeenCalledTimes(2);
      f.form.dispatch("submit");
      expect(f.fetch).toHaveBeenCalledTimes(2);
      f.requests[1]!.resolve(success());
      await flush();
      expect(f.bio.textContent).toBe("New write");
      f.edit.dispatch("click");
      f.cancel();
      expect(f.form.elements.bio!.value).toBe("New write");
    },
  );

  it("orders persistence: the cancelled write settles before the newer write is sent", async () => {
    const f = fixture();
    const store: string[] = [];
    f.enter({ bio: "A" });
    f.form.dispatch("submit");
    f.cancel();
    f.enter({ bio: "B" });
    f.form.dispatch("submit");
    expect(f.fetch).toHaveBeenCalledOnce();
    store.push("A");
    f.requests[0]!.resolve(success());
    await flush();
    f.form.dispatch("submit");
    expect(f.fetch).toHaveBeenCalledTimes(2);
    store.push("B");
    f.requests[1]!.resolve(success());
    await flush();
    expect(store).toEqual(["A", "B"]);
    expect(f.bio.textContent).toBe("B");
  });

  it("marks the form busy with a polite status while a save is unsettled, then clears both", async () => {
    const f = fixture();
    expect(f.form.getAttribute("aria-busy")).toBeNull();
    f.enter({ bio: "A" });
    f.form.elements.bio!.focus();
    f.form.dispatch("submit");
    expect(f.form.getAttribute("aria-busy")).toBe("true");
    const status = f.notice(PROFILE_PENDING_TESTID);
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.textContent).toBe(PROFILE_COPY.saving);
    expect(f.root.children.indexOf(status!)).toBe(f.root.children.indexOf(f.form) + 1);
    expect(status?.scrolls).toEqual([]);
    expect(f.document.activeElement).toBe(f.form.elements.bio);
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.form.getAttribute("aria-busy")).toBeNull();
    expect(f.notice(PROFILE_PENDING_TESTID)).toBeNull();
    expect(f.notice("profile-saved")).not.toBeNull();
  });

  it("tells the member the earlier save is still finishing when Save is pressed while pending", async () => {
    const f = fixture();
    f.enter({ bio: "A" });
    f.form.dispatch("submit");
    f.cancel();
    f.enter({ bio: "B" });
    f.form.elements.bio!.focus();
    const event = f.form.dispatch("submit");
    expect(event.preventDefault).toHaveBeenCalled();
    expect(f.fetch).toHaveBeenCalledOnce();
    const status = f.notice(PROFILE_PENDING_TESTID);
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.textContent).toBe(PROFILE_COPY.stillSaving);
    expect(f.root.children.indexOf(status!)).toBe(f.root.children.indexOf(f.form) + 1);
    expect(status?.scrolls).toEqual([{ block: "nearest" }]);
    expect(f.form.getAttribute("aria-busy")).toBe("true");
    expect(f.document.activeElement).toBe(f.form.elements.bio);
    expect(f.form.elements.bio!.value).toBe("B");
    f.cancel();
    expect(f.form.getAttribute("aria-busy")).toBe("true");
    expect(f.notice(PROFILE_PENDING_TESTID)?.textContent).toBe(PROFILE_COPY.saving);
    f.requests[0]!.reject(new Error("offline"));
    await flush();
    expect(f.form.getAttribute("aria-busy")).toBeNull();
    expect(f.notice(PROFILE_PENDING_TESTID)).toBeNull();
    f.enter({ bio: "B" });
    f.form.dispatch("submit");
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.notice(PROFILE_PENDING_TESTID)?.textContent).toBe(PROFILE_COPY.saving);
  });

  it("ignores delayed validation JSON after cancel; newer save waits until it settles", async () => {
    const f = fixture();
    const json = deferred<unknown>();
    f.enter({ bio: "Old invalid write" });
    f.form.dispatch("submit");
    f.requests[0]!.resolve({ ok: false, status: 422, json: () => json.promise });
    await flush();
    f.cancel();
    f.enter({ bio: "Accepted" });
    f.form.dispatch("submit");
    expect(f.fetch).toHaveBeenCalledOnce();
    json.resolve({ errors: { bio: "Old validation error" } });
    await flush();
    expect(f.notice("profile-error")).toBeNull();
    f.form.dispatch("submit");
    f.requests[1]!.resolve(success());
    await flush();
    expect(f.bio.textContent).toBe("Accepted");
    expect(f.notice("profile-saved")).not.toBeNull();
  });

  it.each(["validation", "network", "server"] as const)(
    "keeps input and allows retry after %s failure",
    async (outcome) => {
      const f = fixture();
      f.enter({ bio: "Keep this draft", games_text: "Go" });
      f.form.dispatch("submit");
      if (outcome === "network") f.requests[0]!.reject(new Error("offline"));
      else
        f.requests[0]!.resolve({
          ok: false,
          status: outcome === "validation" ? 422 : 503,
          json: async () => ({ errors: { bio: "Bio rejected" } }),
        });
      await flush();
      const alert = f.notice(outcome === "validation" ? "profile-error" : "profile-save-failed");
      expect(alert?.getAttribute("role")).toBe("alert");
      expect(f.document.activeElement).toBe(alert);
      expect(f.form.hidden).toBe(false);
      expect(f.form.elements.bio!.value).toBe("Keep this draft");
      expect(f.departure().defaultPrevented).toBe(true);
      expect(f.form.elements.bio!.defaultValue).toBe("Original bio");
      f.form.dispatch("submit");
      f.requests[1]!.resolve(success());
      await flush();
      expect(f.notice("profile-error")).toBeNull();
      expect(f.notice("profile-save-failed")).toBeNull();
      expect(f.bio.textContent).toBe("Keep this draft");
    },
  );

  it("keeps a newer draft typed during save, then resets to the accepted snapshot", async () => {
    const f = fixture();
    f.enter({ bio: "  Accepted bio  ", games_text: "Chess\n Go ", timezone: "" });
    f.form.dispatch("submit");
    f.enter({ bio: "Newer unsaved draft" });
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.form.hidden).toBe(false);
    expect(f.editControl.hidden).toBe(true);
    expect(f.form.elements.bio!.value).toBe("Newer unsaved draft");
    expect(f.bio.textContent).toBe("Accepted bio");
    f.cancel();
    expect(f.form.elements.bio!.value).toBe("Accepted bio");
    expect(f.form.elements.games_text!.value).toBe("Chess\nGo");
    expect(f.notice("profile-saved")).toBeNull();
  });

  it("renders cleared values and literal text without interpreting HTML", async () => {
    const f = fixture();
    f.enter({ bio: "<b>literal</b>", games_text: "<img onerror=oops>", timezone: "UTC" });
    f.form.dispatch("submit");
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.bio.textContent).toBe("<b>literal</b>");
    expect(f.bio.querySelector("b")).toBeNull();
    expect(f.games.querySelector("li")?.textContent).toBe("<img onerror=oops>");
    expect(f.games.querySelector("img")).toBeNull();
    f.edit.dispatch("click");
    f.enter({ bio: "   ", games_text: "\n\r\n", timezone: "" });
    f.form.dispatch("submit");
    f.requests[1]!.resolve(success());
    await flush();
    expect(f.bio.textContent).toBe("New here. More soon.");
    expect(f.games.textContent).toBe("Add the games you keep coming back to.");
    expect(f.games.querySelector("ul")).toBeNull();
    expect(f.timezone.hidden).toBe(false);
    expect(f.timezone.textContent).toBe("Timezone: Add yours so people know when you are around.");
    f.edit.dispatch("click");
    expect(f.form.elements.bio!.value).toBe("");
    expect(f.form.elements.games_text!.value).toBe("");
  });

  it("tells the owner what is missing, and shows the new-member panel only while nothing is filled in", async () => {
    const f = fixture();
    expect(f.newMember.hidden).toBe(true);
    f.enter({ bio: "", games_text: "Go", timezone: "" });
    f.form.dispatch("submit");
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.bio.textContent).toBe("You have not added a bio yet.");
    expect(f.timezone.textContent).toBe("Timezone: Add yours so people know when you are around.");
    expect(f.newMember.hidden).toBe(true);
    f.edit.dispatch("click");
    f.enter({ bio: "", games_text: "", timezone: "" });
    f.form.dispatch("submit");
    f.requests[1]!.resolve(success());
    await flush();
    expect(f.bio.textContent).toBe("New here. More soon.");
    expect(f.newMember.hidden).toBe(false);
    f.edit.dispatch("click");
    f.enter({ bio: "Hello", games_text: "", timezone: "" });
    f.form.dispatch("submit");
    f.requests[2]!.resolve(success());
    await flush();
    expect(f.bio.textContent).toBe("Hello");
    expect(f.newMember.hidden).toBe(true);
  });

  it("mirrors the owner empty-state copy and testids from the shared contract", () => {
    for (const copy of [
      PROFILE_EMPTY_COPY.bioOwner,
      PROFILE_EMPTY_COPY.bioNew,
      PROFILE_EMPTY_COPY.gamesOwner,
      PROFILE_EMPTY_COPY.timezoneOwner,
      PROFILE_NEW_MEMBER_TESTID,
      PROFILE_NEW_MEMBER_CTA_TESTID,
    ])
      expect(binder).toContain(copy);
  });

  it("reopens the collapsed editor from the new-member call to action", async () => {
    const f = fixture();
    f.enter({ bio: "", games_text: "", timezone: "" });
    f.form.dispatch("submit");
    f.requests[0]!.resolve(success());
    await flush();
    expect(f.form.hidden).toBe(true);
    expect(f.newMember.hidden).toBe(false);
    const click = f.cta.dispatch("click");
    expect(click.preventDefault).toHaveBeenCalledOnce();
    expect(f.form.hidden).toBe(false);
    expect(f.editControl.hidden).toBe(true);
    expect(f.document.activeElement).toBe(f.heading);
  });

  it.each([401, 419, 302, 0])(
    "keeps expiry durable after response %s, blocks repeat PATCHes and preserves every draft field until reset",
    async (status) => {
      const f = fixture("?edit=1&tab=games");
      const draft = {
        bio: "  Keep this draft  ",
        games_text: " Go \nChess\nGo",
        timezone: "Asia/Tokyo",
      };
      f.enter(draft);
      f.form.dispatch("submit");
      f.requests[0]!.resolve({
        ok: false,
        status,
        type: status === 0 ? "opaqueredirect" : "basic",
      });
      await flush();
      const expired = f.notice("profile-session-expired")!;
      expect(expired.getAttribute("role")).toBe("alert");
      expect(expired.textContent).toContain("Your session expired. Your changes are still here.");
      expect(expired.querySelector('[data-testid="profile-recovery-link"]')?.href).toBe(
        `/auth/recover?next=${encodeURIComponent("/members/100000000000000001?edit=1&tab=games")}`,
      );
      expect(f.document.activeElement).toBe(expired);
      f.edit.dispatch("click");
      expect(f.notice("profile-session-expired")).toBe(expired);
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(f.form.dispatch("submit").preventDefault).toHaveBeenCalledOnce();
        expect(f.notice("profile-session-expired")?.getAttribute("role")).toBe("alert");
        expect(f.document.activeElement).toBe(f.notice("profile-session-expired"));
      }
      expect(f.root.querySelectorAll('[data-testid="profile-session-expired"]')).toHaveLength(1);
      expect(f.fetch).toHaveBeenCalledOnce();
      expect(f.form.hidden).toBe(false);
      for (const [key, value] of Object.entries(draft))
        expect(f.form.elements[key]!.value).toBe(value);
      expect(f.form.elements.bio!.defaultValue).toBe("Original bio");
      expect(f.form.elements.games_text!.defaultValue).toBe("Chess");
      expect(f.form.elements.timezone!.defaultValue).toBe("UTC");
      expect(f.bio.textContent).toBe("Original bio");
      expect(f.games.textContent).toBe("Chess");
      expect(f.timezone.textContent).toBe("Timezone: UTC");
      expect(f.notice("profile-saved")).toBeNull();

      f.cancel();
      expect(f.notice("profile-session-expired")).toBeNull();
      expect(f.form.elements.bio!.value).toBe("Original bio");
      expect(f.form.elements.games_text!.value).toBe("Chess");
      expect(f.form.elements.timezone!.value).toBe("UTC");
      expect(f.document.activeElement).toBe(f.name);
      expect(f.fetch).toHaveBeenCalledOnce();
      f.form.dispatch("submit");
      expect(f.fetch).toHaveBeenCalledTimes(2);
      f.requests[1]!.resolve(success());
      await flush();
      expect(f.notice("profile-saved")?.getAttribute("role")).toBe("status");
    },
  );

  it("handles a cancelable window expiry event locally without sending or losing the draft", () => {
    const f = fixture("?tab=games");
    const draft = {
      bio: "Event-expired draft",
      games_text: "Go\nChess",
      timezone: "Europe/London",
    };
    f.enter(draft);
    const event = new Event("two:session-expired", { cancelable: true });
    expect(f.window.dispatchEvent(event)).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    const expired = f.notice("profile-session-expired")!;
    expect(expired.getAttribute("role")).toBe("alert");
    expect(f.document.activeElement).toBe(expired);
    expect(expired.querySelector('[data-testid="profile-recovery-link"]')?.href).toBe(
      `/auth/recover?next=${encodeURIComponent("/members/100000000000000001?tab=games")}`,
    );
    expect(f.departure().defaultPrevented).toBe(true);
    expired
      .querySelector('[data-testid="profile-recovery-link"]')
      ?.dispatch("click", { button: 0 });
    expect(f.departure().defaultPrevented).toBe(false);
    f.edit.dispatch("click");
    expect(f.notice("profile-session-expired")).toBe(expired);
    f.form.dispatch("submit");
    f.form.dispatch("submit");
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.root.querySelectorAll('[data-testid="profile-session-expired"]')).toHaveLength(1);
    for (const [key, value] of Object.entries(draft))
      expect(f.form.elements[key]!.value).toBe(value);
    expect(f.form.hidden).toBe(false);
    f.cancel();
    expect(f.notice("profile-session-expired")).toBeNull();
    expect(f.form.elements.bio!.value).toBe("Original bio");
    expect(f.form.elements.games_text!.value).toBe("Chess");
    expect(f.form.elements.timezone!.value).toBe("UTC");
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("keeps client validation and the submitted request contract intact", () => {
    const f = fixture();
    f.enter({ bio: "x".repeat(1001) });
    f.form.dispatch("submit");
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.notice("profile-error")?.textContent).toContain("1000 characters");
    f.enter({ bio: "<b>literal</b>", games_text: "Chess\nGo", timezone: "UTC" });
    f.form.dispatch("submit");
    expect(f.notice("profile-error")).toBeNull();
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith("/members/100000000000000001", {
      method: "PATCH",
      headers: { "content-type": "application/json", accept: "application/json" },
      credentials: "same-origin",
      redirect: "manual",
      body: JSON.stringify({
        bio: "<b>literal</b>",
        games_text: "Chess\nGo",
        timezone: "UTC",
        website: "",
        formOpenedAt: 1800000000000,
      }),
    });
  });

  it("preserves the visible no-JS POST form and hides enhancement-only re-edit control", () => {
    const html = jsx(ProfilePage, {
      member: {
        id: "100000000000000001",
        username: "Fixture",
        avatar: null,
        bio: "Original bio",
        games: ["Chess"],
        timezone: "UTC",
      },
      isOwner: true,
      appUrl: "https://next.example.test",
    }).toString();
    expect(html).toMatch(
      /<form method="post" action="\/members\/100000000000000001" data-testid="profile-form">/,
    );
    expect(html).toContain('name="_method" value="PATCH"');
    expect(html).toMatch(
      /<div data-testid="profile-edit-control" hidden=""><button class="btn" type="button" data-testid="profile-edit-again">/,
    );
    expect(html).toContain('data-testid="profile-bio"');
    expect(html).toContain('data-testid="profile-games"');
    expect(html).toContain('data-testid="profile-timezone"');
    expect(html).toContain('name="website"');
    expect(html).toContain('name="formOpenedAt"');
    expect(html).toContain('type="reset" data-testid="profile-cancel"');
    const viewer = jsx(ProfilePage, {
      member: {
        id: "100000000000000001",
        username: "Fixture",
        avatar: null,
        bio: null,
        games: [],
        timezone: null,
      },
      isOwner: false,
      appUrl: "https://next.example.test",
    }).toString();
    expect(viewer).not.toContain('data-testid="profile-edit-again"');
    expect(viewer).not.toContain('data-testid="profile-new-member"');
  });
});
