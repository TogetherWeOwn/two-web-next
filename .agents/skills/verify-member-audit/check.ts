import assert from "node:assert/strict";
import { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { type AccessEntry, MEMBER_ACCESS_AUDIT_TIMEOUT_MS } from "../../../src/access-log.ts";
import {
  declareMemberResult,
  keyedMemberRead,
  memberQueryPermit,
  memberReadResponse,
  type MemberRead,
} from "../../../src/member-reads.ts";

const members = {
  A: { viewer: "1".repeat(10), subject: "3".repeat(10) },
  B: { viewer: "2".repeat(10), subject: "4".repeat(10) },
};

const outcomes = {
  open: { writes: 0, status: undefined },
  ready: { writes: 0, status: undefined },
  unfinished: { writes: 0, status: 503 },
  refused: { writes: 0, status: 503 },
  writing: { writes: 1, status: undefined },
  expired: { writes: 1, status: 503 },
  denied: { writes: 1, status: 503 },
  released: { writes: 1, status: 200 },
};

type Name = keyof typeof members;
type Phase = keyof typeof outcomes;
type Pair = Record<Name, Phase>;
type Event = keyof ReturnType<typeof request>["events"];
type Step = { name: Name; event: Event; states: Pair };

const moves: Record<Phase, [Event, Phase][]> = {
  open: [
    ["rows", "ready"],
    ["end", "unfinished"],
  ],
  unfinished: [["rows", "refused"]],
  ready: [["end", "writing"]],
  writing: [
    ["recorded", "released"],
    ["missing", "denied"],
    ["reject", "denied"],
    ["deadline", "expired"],
  ],
  expired: [
    ["recorded", "denied"],
    ["missing", "denied"],
    ["reject", "denied"],
  ],
  released: [],
  refused: [],
  denied: [],
};

function* schedules(states: Pair, waiting: Name[] = [], steps: Step[] = []): Generator<Step[]> {
  const names: Name[] = ["A", "B"];
  if (names.every((name) => moves[states[name]].length === 0)) yield steps;
  for (const name of names) {
    for (const [event, target] of moves[states[name]]) {
      if (event === "deadline" && waiting[0] !== name) continue;
      const next = { ...states, [name]: target };
      const queue = target === "writing" ? [...waiting, name] : waiting.filter((id) => id !== name);
      yield* schedules(next, queue, [...steps, { name, event, states: next }]);
    }
  }
}

function read(owners: string[] | Promise<string[]>) {
  return keyedMemberRead(async () => {
    memberQueryPermit();
    declareMemberResult(await owners);
  });
}

function request(name: Name) {
  const { viewer, subject } = members[name];
  const shared = "5".repeat(10);
  const rows = Promise.withResolvers<string[]>();
  const audit = Promise.withResolvers<boolean>();
  const writes: AccessEntry[] = [];
  const hooks: (string | null)[] = [];
  const cookie = `render=${name}`;
  const reads: MemberRead = {
    resource: "leaderboard",
    action: "list",
    route: "leaderboards.members",
  };
  const expected: AccessEntry = {
    ...reads,
    viewerDiscordId: viewer,
    viewerUserId: viewer,
    subjectUserIds: [subject, shared],
  };
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let deadline: number;
  let response: Response | undefined;
  let body: string | undefined;

  const result = memberReadResponse(
    { method: "GET", route: "/leaderboards/members" },
    () => ({ ...reads, viewer }),
    (entry) => {
      writes.push({ ...entry, subjectUserIds: entry.subjectUserIds.toSorted() });
      return audit.promise;
    },
    async () => {
      await read([viewer, shared]);
      const content = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          controller.enqueue(new TextEncoder().encode(name));
          return read(rows.promise);
        },
      });
      return new Response(content, { headers: { "set-cookie": cookie } });
    },
    async (released) => {
      hooks.push(released.headers.get("set-cookie"));
    },
  ).then(async (received) => {
    response = received;
    body = await response.text();
  });

  const events = {
    rows: () => rows.resolve([subject, shared]),
    end() {
      mock.timers.tick(1);
      deadline = Date.now() + MEMBER_ACCESS_AUDIT_TIMEOUT_MS;
      stream.close();
    },
    recorded: () => audit.resolve(true),
    missing: () => audit.resolve(false),
    reject: () => audit.reject(new Error("audit unavailable")),
    deadline: () => mock.timers.tick(deadline - Date.now()),
  };
  return {
    events,
    result,
    check(state: Phase) {
      const { writes: count, status } = outcomes[state];
      const released = status === 200;
      assert.equal(writes.length, count, `${name} audit count`);
      if (count) assert(isDeepStrictEqual(writes[0], expected), `${name} wrong audit entry`);
      assert.deepEqual(hooks, released ? [cookie] : [], `${name} afterRelease`);
      assert.equal(response?.status, status, `${name} status`);
      if (status === undefined) return;
      assert(response);
      assert.equal(response.headers.get("cache-control"), "private, no-store", `${name} cache`);
      const cookies = response.headers.getSetCookie();
      assert.deepEqual(cookies, released ? [cookie] : [], `${name} cookies`);
      const refusal = "Member data is temporarily unavailable.";
      assert.equal(body, released ? name : refusal, `${name} body`);
    },
  };
}

const initial: Pair = { A: "open", B: "open" };
const checked = new Set<string>();
let overlapping = 0;
let trace: string[] = [];
mock.method(console, "error", () => {});
mock.timers.enable({ apis: ["Date", "setTimeout"] });
try {
  for (const steps of schedules(initial)) {
    trace = ["start both"];
    const requests = { A: request("A"), B: request("B") };
    const observe = async (states: Pair) => {
      await setImmediate();
      requests.A.check(states.A);
      requests.B.check(states.B);
    };
    await observe(initial);
    for (const { name, event, states } of steps) {
      trace.push(`${name} ${event}`);
      requests[name].events[event]();
      await observe(states);
    }
    await Promise.all([requests.A.result, requests.B.result]);
    if (steps.some(({ states }) => states.A === "writing" && states.B === "writing")) overlapping++;
    checked.add(trace.join(", "));
  }
  assert.equal(checked.size, 1326, "distinct schedules");
  assert.equal(overlapping, 486, "schedules with two pending audits");
  console.log(`PASS ${checked.size} schedules, ${overlapping} with two pending audits`);
} catch (error) {
  console.log(`FAIL ${trace.join(", ")}\n${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  mock.reset();
}
