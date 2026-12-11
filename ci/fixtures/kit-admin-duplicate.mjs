import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { serializeOuter } from "parse5";
import { SESSION_COOKIE } from "../parity/fixture.mjs";
import {
  parseRenderedPage,
  renderedAttribute,
  renderedElements,
  renderedText,
} from "../rendered-page.mjs";

const dispatchHeader = "x-fixture-duplicate-dispatches";
const invalidTitle = "   ";
const invalidDescription = "Repair this source <fixture-value>";
const titleError = "Give the event a title.";
export const duplicateIp = "192.0.2.195";

export async function prepareAdminDuplicateProbe(worker, entry) {
  await writeFile(
    entry,
    `import worker from ${JSON.stringify(worker)};
import { withEnv } from "cloudflare:workers";
import { AsyncLocalStorage } from "node:async_hooks";

const duplicate = new AsyncLocalStorage();
const transport = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const rejectSend = duplicate.getStore();
  if (rejectSend) return rejectSend();
  return transport(input, init);
};

export default {
  ...worker,
  async fetch(request, bindings, context) {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" || !/^\\/admin\\/events\\/[^/]+\\/duplicate$/.test(path)) {
      return worker.fetch(request, bindings, context);
    }
    let sends = 0;
    function rejectSend() {
      sends++;
      throw new Error("Unexpected outbound copy-to-draft dispatch");
    }
    const queue = { send: rejectSend, sendBatch: rejectSend };
    const fixture = {
      ...bindings,
      SYNC_EVENT_QUEUE: queue,
      INTERNAL_ACTION_QUEUE: queue,
      BOT_ENDPOINT_URL: "https://fixture-copy-draft.invalid",
      BOT_KEY_ID: "fixture-copy-draft",
      BOT_SHARED_SECRET: "synthetic-copy-draft-fixture",
    };
    const input = new Request(request);
    input.headers.set("cf-connecting-ip", ${JSON.stringify(duplicateIp)});
    const response = await duplicate.run(rejectSend, () =>
      withEnv(fixture, () => worker.fetch(input, fixture, context)));
    if (sends !== 0) throw new Error("Copy-to-draft attempted an outbound send");
    const headers = new Headers(response.headers);
    headers.set(${JSON.stringify(dispatchHeader)}, String(sends));
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};
`,
  );
}

function fixtureKey() {
  return `0${randomBytes(13).toString("hex").slice(0, 25).toUpperCase()}`;
}

export async function assertAdminDuplicateServing({
  kit,
  off,
  hono,
  sql,
  moderatorId,
  moderator,
  newModerator,
  expiredModerator,
  renewedModerator,
  member,
  visit,
}) {
  const sourceKey = fixtureKey();
  const invalidKey = fixtureKey();
  const missingKey = fixtureKey();
  const malformedKey = `malformed-${fixtureKey()}`;
  const sourcePath = `/admin/events/${sourceKey}`;
  const duplicate = `${sourcePath}/duplicate`;
  const title = "Fixture published source";
  const copiedTitle = `Copy of ${title}`;
  await sql`
    insert into events (event_key, title, description, starts_at, ends_at, timezone, location,
                        status, rsvp_open, discord_event_id, created_by)
    values (${sourceKey}, ${title}, 'Copy this detail', '2099-10-01T12:00:00Z', '2099-10-01T13:00:00Z',
            'UTC', 'Fixture venue', 'published', false, ${moderatorId}, ${moderatorId}),
           (${invalidKey}, ${invalidTitle}, ${invalidDescription},
            '2099-10-02T12:00:00Z', '2099-10-02T13:00:00Z',
            'UTC', 'Fixture venue', 'draft', true, null, ${moderatorId}),
           (${malformedKey}, 'Malformed fixture key', 'Key admission probe', '2099-10-03T12:00:00Z',
            '2099-10-03T13:00:00Z', 'UTC', 'Fixture venue', 'draft', true, null, ${moderatorId})
  `;

  async function snapshot() {
    const events = await sql`
      select to_jsonb(events) as row from events where created_by = ${moderatorId} order by id
    `;
    const audits = await sql`
      select to_jsonb(activity_log) as row from activity_log
      where causer_id = ${moderatorId} order by id
    `;
    const [{ queued, failed }] = await sql`select
      (select count(*)::int from queue_jobs) as queued,
      (select count(*)::int from queue_failed_jobs) as failed`;
    return {
      events: events.map(({ row }) => row),
      audits: audits.map(({ row }) => row),
      queued,
      failed,
    };
  }

  async function throttleHits() {
    const [{ count }] = await sql`
      select count(*)::int from web_throttle_hits where bucket = ${`admin-write:${duplicateIp}`}
    `;
    return count;
  }

  const overCap = `pad=${"x".repeat(4093)}`;
  const invalidPath = `/admin/events/${invalidKey}`;
  const recovery = `/auth/recover?next=${encodeURIComponent(sourcePath)}`;
  const expired = await expiredModerator();
  const cases = [
    { status: 403, cookie: member, body: overCap, message: /You do not have access to this/ },
    {
      status: 403,
      cookie: moderator,
      origin: "https://untrusted.example",
      accept: "application/json",
      body: overCap,
      message: /"error":"cross_origin"/,
    },
    {
      status: 413,
      cookie: moderator,
      body: overCap,
      message: /That request is too large/,
    },
    {
      status: 404,
      cookie: moderator,
      path: `/admin/events/${missingKey}/duplicate`,
      message: /Event not found/,
      hits: 1,
    },
    {
      status: 404,
      cookie: moderator,
      path: `/admin/events/${malformedKey}/duplicate`,
      message: /Event not found/,
      hits: 1,
    },
    {
      status: 422,
      cookie: moderator,
      path: `${invalidPath}/duplicate`,
      message: /Give the event a title\./,
      hits: 1,
    },
  ];
  const parity = new Map();
  for (const [target, direct] of [hono, off, kit].flatMap((worker) => [
    [worker, false],
    [worker, true],
  ])) {
    const owned = target === kit;
    const label = `${target.name} ${direct ? "direct" : "native"} duplicate`;
    const before = await snapshot();
    const post = async (
      path,
      status,
      { cookie, origin = target.origin, accept = "text/html", body = "", hits = 1 } = {},
    ) => {
      const previousHits = await throttleHits();
      const result = await visit(target, path, status, {
        method: "POST",
        headers: {
          accept,
          origin,
          cookie: cookie ?? "",
          "content-type": direct ? "application/json" : "application/x-www-form-urlencoded",
        },
        body,
        owned,
      });
      assert.equal((await throttleHits()) - previousHits, hits, `${label} ${status} spend`);
      return result;
    };
    const guest = direct
      ? { status: 401, json: { error: "unauthenticated", recovery } }
      : { status: 303, location: recovery, cookies: 1 };
    const refusals = [];
    for (const test of [guest, { ...guest, cookie: expired }, ...cases]) {
      const { headers, text } = await post(test.path ?? duplicate, test.status, {
        ...test,
        hits: test.hits ?? 0,
      });
      assert.equal(headers.get(dispatchHeader), "0", `${target.name}: refusal sends`);
      assert.equal(headers.get("location"), test.location ?? null);
      assert.equal(headers.getSetCookie().length, test.cookies ?? 0);
      if (test.cookies) {
        assert.match(headers.getSetCookie()[0], /^__Host-two_expired_write=/);
      }
      if (test.json) {
        assert.deepEqual(JSON.parse(text), {
          ...test.json,
          request_id: headers.get("x-request-id"),
        });
      }
      if (test.message) assert.match(text, test.message);
      let parityBody = text;
      if (test.status === 422) {
        assert.match(text, /^<!doctype html>/i);
        assert.match(headers.get("content-type") ?? "", /^text\/html; charset=utf-8$/i);
        assert.equal(headers.get("x-content-type-options"), "nosniff");
        const page = parseRenderedPage(text);
        const [heading] = renderedElements(page, { tag: "h1" });
        const [titleInput] = renderedElements(page, { tag: "input", id: "f-title" });
        const [description] = renderedElements(page, { tag: "textarea", id: "f-description" });
        const [fieldError] = renderedElements(page, { id: "f-title-error" });
        assert.equal(renderedText(heading).trim(), "Edit");
        assert.ok(titleInput && fieldError, `${label} renders the title field and its error`);
        assert.equal(renderedAttribute(titleInput, "value"), invalidTitle);
        assert.equal(renderedText(description), invalidDescription);
        assert.equal(renderedAttribute(titleInput, "aria-invalid"), "true");
        assert.match(renderedAttribute(titleInput, "aria-describedby"), /\bf-title-error\b/);
        assert.match(renderedText(fieldError), test.message);
        const saveForm = [...renderedElements(page, { tag: "form" })].find(
          (form) => renderedAttribute(form, "action") === invalidPath,
        );
        assert.ok(saveForm, `${label} renders the source save form`);
        assert.equal(renderedAttribute(saveForm, "method"), "post");
        assert.ok(
          [...renderedElements(page, { tag: "link" })].some(
            (link) => renderedAttribute(link, "href") === "/styles.css",
          ),
        );
        // The two shells differ. Compare the entire shared editor form.
        parityBody = serializeOuter(saveForm);
      }
      refusals.push({
        type: headers.get("content-type"),
        cache: headers.get("cache-control"),
        body: parityBody
          .replaceAll(target.origin, "ORIGIN")
          .replaceAll(headers.get("x-request-id"), "REQUEST_ID"),
      });
    }
    const wrongMethod = await visit(target, duplicate, 302, { owned: false });
    assert.equal(wrongMethod.headers.get("location"), "/auth/discord");
    assert.deepEqual(
      await snapshot(),
      before,
      "refusals and GET preserved events, audits and queue ledgers",
    );

    let action = duplicate;
    let cookie = moderator;
    if (!direct) {
      const editor = await visit(target, sourcePath, 200, {
        owned,
        headers: { accept: "text/html", cookie: await newModerator() },
      });
      const forms = [...renderedElements(parseRenderedPage(editor.text), { tag: "form" })];
      const matching = forms.filter((form) => renderedAttribute(form, "action") === duplicate);
      assert.equal(matching.length, 1, `${label} form count`);
      assert.equal(renderedAttribute(matching[0], "method"), "post");
      action = renderedAttribute(matching[0], "action");
      cookie = renewedModerator(editor.headers);
    }
    const { headers, text } = await post(action, 303, {
      cookie,
      body: direct ? JSON.stringify("x".repeat(4094)) : "",
    });
    assert.equal(headers.get(dispatchHeader), "0", `${target.name}: successful duplicate sends`);
    const location = headers.get("location") ?? "";
    assert.match(location, /^\/admin\/events\/[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    assert.notEqual(location, sourcePath);
    assert.equal(text, "");
    assert.equal(headers.getSetCookie().length, 0);

    const after = await snapshot();
    assert.deepEqual(
      after.events.slice(0, -1),
      before.events,
      "every original event row is unchanged",
    );
    assert.equal(after.events.length, before.events.length + 1);
    const copy = after.events.at(-1);
    assert.equal(location, `/admin/events/${copy.event_key}`);
    assert.equal(copy.title, copiedTitle);
    assert.equal(copy.status, "draft");
    assert.equal(copy.rsvp_open, true);
    assert.equal(copy.discord_event_id, null);
    assert.equal(copy.created_by, moderatorId);
    const original = before.events.find(({ event_key }) => event_key === sourceKey);
    for (const field of ["description", "location", "starts_at", "ends_at", "timezone"]) {
      assert.equal(copy[field], original[field], `copy preserves ${field}`);
    }
    assert.deepEqual(after.audits.slice(0, -1), before.audits, "original audit rows are unchanged");
    assert.equal(after.audits.length, before.audits.length + 1);
    const audit = after.audits.at(-1);
    assert.equal(audit.subject_type, "Event");
    assert.equal(audit.subject_id, copy.event_key);
    assert.equal(audit.causer_id, moderatorId);
    assert.equal(audit.description, `duplicated event ${copiedTitle} from ${title}`);
    assert.deepEqual(audit.properties.status, { before: null, after: "draft" });
    assert.deepEqual(audit.properties.eventKey, { before: null, after: copy.event_key });
    assert.deepEqual(audit.properties.title, { before: null, after: copiedTitle });
    assert.equal(after.queued, before.queued);
    assert.equal(after.failed, before.failed);

    const { id, createdAt, updatedAt, eventKey, ...auditChanges } = audit.properties;
    const contract = { refusals, auditChanges, redirectType: headers.get("content-type") };
    const baseline = parity.get(direct);
    if (baseline) assert.deepEqual(contract, baseline, `${label} response and audit parity`);
    else parity.set(direct, contract);
  }

  const screenshotRoot = process.env.KIT_PUBLIC_VOICE_SCREENSHOTS;
  if (screenshotRoot) {
    const directory = join(screenshotRoot, "admin-event-duplicate");
    await mkdir(directory, { recursive: true });
    const before = await snapshot();
    await assertDuplicateRecoveryInBrowser({ kit, hono, directory, invalidPath, newModerator });
    assert.deepEqual(
      await snapshot(),
      before,
      "browser recovery preserved events, audit and queues",
    );
  }
  console.log(
    "PASS installed Worker duplicate native and direct submissions, admission, cap, draft, audit and zero dispatch",
  );
}

async function assertDuplicateRecoveryInBrowser({
  kit,
  hono,
  directory,
  invalidPath,
  newModerator,
}) {
  const { chromium, expect } = await import("@playwright/test");
  const browser = await chromium.launch();
  try {
    for (const [renderer, worker] of [
      ["hono", hono],
      ["kit", kit],
    ]) {
      const page = await browser.newPage({ javaScriptEnabled: false });
      try {
        page.setDefaultTimeout(10_000);
        const cookie = await newModerator();
        await page.context().addCookies([
          {
            name: SESSION_COOKIE,
            value: cookie.slice(SESSION_COOKIE.length + 1),
            domain: new URL(worker.origin).hostname,
            path: "/",
            secure: true,
            httpOnly: true,
          },
        ]);
        assert.equal((await page.goto(worker.origin + invalidPath))?.status(), 200);
        const url = `${worker.origin}${invalidPath}/duplicate`;
        const [response] = await Promise.all([
          page.waitForResponse(
            (result) => result.url() === url && result.request().method() === "POST",
          ),
          page.getByTestId("duplicate-event").click(),
        ]);
        assert.equal(response.status(), 422);
        assert.equal(await response.headerValue("x-two-renderer"), worker === kit ? "kit" : null);
        assert.equal(await response.headerValue(dispatchHeader), "0");
        await expect(page).toHaveURL(url);
        await expect(page.getByTestId("error-title")).toHaveText(titleError);
        await expect(page.locator("#f-title")).toHaveValue(invalidTitle);
        await expect(page.locator("#f-description")).toHaveValue(invalidDescription);
        await expect(page.locator("form[data-event-editor]")).toHaveAttribute(
          "action",
          invalidPath,
        );
        await expect(page.getByTestId("save-event")).toBeEnabled();
        for (const viewport of [
          { width: 1280, height: 800 },
          { width: 390, height: 844 },
        ]) {
          await page.setViewportSize(viewport);
          await page.screenshot({
            path: join(directory, `${renderer}-${viewport.width}.png`),
            fullPage: true,
          });
        }
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log("PASS native duplicate recovery without JavaScript at desktop and mobile widths");
}
