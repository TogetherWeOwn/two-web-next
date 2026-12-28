import { parse } from "parse5";
import { beforeAll, expect, it, vi } from "vitest";
import { attr, elements, submittedFields, textOf } from "./helpers/kit-edit-controls";
import { FIXED_NOW, ORIGIN, OWNER, participationFixture } from "./helpers/profile-participation";

const path = `/members/${OWNER}`;

async function profileForm(response, status) {
  expect(response.status).toBe(status);
  const form = elements(parse(await response.text())).find(
    (el) => el.tagName === "form" && attr(el, "action") === path,
  );
  expect(form).toBeDefined();
  return form;
}

async function rejectedDrafts({ bio, games_text }) {
  vi.setSystemTime(FIXED_NOW);
  try {
    const { request, store } = await participationFixture("completed owner");
    const form = await profileForm(await request(path), 200);
    const fields = submittedFields(form);
    vi.setSystemTime(FIXED_NOW.getTime() + 5000);

    async function submit(timezone, status) {
      const response = await request(path, {
        method: attr(form, "method"),
        headers: { origin: ORIGIN, accept: "text/html" },
        body: new URLSearchParams({ ...fields, bio, games_text, timezone }),
      });
      const draft = await profileForm(response, status);
      const textareas = elements(draft).filter((el) => el.tagName === "textarea");
      const value = (name) => {
        const field = textareas.find((el) => attr(el, "name") === name);
        expect(field).toBeDefined();
        return textOf(field);
      };
      return { bio: value("bio"), games_text: value("games_text") };
    }

    const invalid = await submit("Mars/Olympus", 422);
    store.save = async () => {
      throw Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" });
    };
    const unavailable = await submit("UTC", 503);
    return { invalid, unavailable };
  } finally {
    vi.useRealTimers();
  }
}

let ordinary;
let leadingBlank;

beforeAll(async () => {
  ordinary = await rejectedDrafts({ bio: "Alice bio", games_text: "Minecraft\r\nFactorio" });
  leadingBlank = await rejectedDrafts({
    bio: "\r\nAlice bio",
    games_text: "\r\nMinecraft\r\nFactorio",
  });
});

it("keeps the bio and separate game lines after a rejected profile save", () => {
  const draft = { bio: "Alice bio", games_text: "Minecraft\nFactorio" };
  expect(ordinary).toEqual({ invalid: draft, unavailable: draft });
});

it("bug 2a754611: a failed save keeps the first blank line in bio and games", () => {
  const draft = { bio: "\nAlice bio", games_text: "\nMinecraft\nFactorio" };
  expect(leadingBlank).toEqual({ invalid: draft, unavailable: draft });
});
