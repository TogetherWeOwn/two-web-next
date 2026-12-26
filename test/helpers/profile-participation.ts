import { serializeSigned } from "./signed-cookie.mjs";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import type { AccessEntry } from "../../src/access-log";
import { createMemoryProfileStore } from "../../src/profiles/store";
import { profilePages } from "./profiles-app";
import { createMemorySessionStore, hashToken, newSessionToken } from "../../src/sessions";

export const OWNER = "100000000000000001";
export const VIEWER = "100000000000000002";
export const ORIGIN = "https://next.example.test";
export type Presentation = "new owner" | "completed owner" | "other member" | "moderator";
const SECRET = "test-session-secret-at-least-32-bytes-long";
export const FIXED_NOW = new Date("2026-10-20T12:00:00Z");

export async function participationFixture(
  presentation: Presentation,
  options: { auditOk?: boolean; member?: boolean; guest?: boolean } = {},
) {
  const isOwner = presentation.endsWith("owner");
  const userId = isOwner ? OWNER : VIEWER;
  const session = {
    userId,
    username: "Private viewer marker",
    avatar: null,
    member: options.member ?? true,
    moderator: presentation === "moderator",
  };
  const sessions = createMemorySessionStore();
  const token = newSessionToken();
  await sessions.create({
    ...session,
    tokenHash: await hashToken(token),
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  let cookie = options.guest
    ? ""
    : (
        await serializeSigned("__Host-two_session", token, SECRET, {
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "Lax",
        })
      ).split(";")[0]!;
  const store = createMemoryProfileStore([
    {
      id: OWNER,
      username: "Fixture member",
      avatar: null,
      bio: presentation === "completed owner" ? "A member who likes board games." : null,
      games: presentation === "completed owner" ? ["Chess"] : [],
      timezone: presentation === "completed owner" ? "Europe/London" : null,
      leaderboardOptOut: true,
    },
  ]);
  const operations: { method: string; args: unknown[] }[] = [];
  const audit: AccessEntry[] = [];
  const accessLog = async (entry: AccessEntry) => {
    audit.push(entry);
    return options.auditOk ?? true;
  };
  const statsReads: string[] = [];
  const app = profilePages({
    sessionStore: sessions,
    store: {
      find(id) {
        operations.push({ method: "find", args: [id] });
        return store.find(id);
      },
      save(id, attrs) {
        operations.push({ method: "save", args: [id, attrs] });
        return store.save(id, attrs);
      },
    },
    stats: async (id) => {
      statsReads.push(id);
      return null;
    },
    accessLog,
    throttle: async () => ({ limited: false }),
  });
  const env = { APP_URL: ORIGIN, SESSION_SECRET: SECRET };
  const path = isOwner ? "/profile" : `/members/${OWNER}`;
  async function request(input: string = path, init: RequestInit = {}) {
    const url = new URL(input, ORIGIN);
    const req = new Request(url, {
      ...init,
      headers: { ...Object.fromEntries(new Headers(init.headers)), cookie },
    });
    const response = await app.request(req, undefined, env);
    const rotated = response.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Host-two_session="));
    if (rotated) cookie = rotated.split(";")[0]!;
    return response;
  }
  return { request, path, cookie, operations, statsReads, audit, store };
}

export async function navigationLinks(html: string) {
  const primary = html.match(/<nav\b[^>]*aria-label="Primary"[^>]*>([\s\S]*?)<\/nav>/i)?.[1] ?? "";
  const matches = [...primary.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)];
  const parser = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      compatibilityDate: "2026-09-29",
      outboundService: async () => {
        throw new Error("External network forbidden in label parser");
      },
      script: `export default {
        async fetch(request) {
          const labels = [];
          for (const fragment of await request.json()) {
            let text = "";
            const parsed = new HTMLRewriter().onDocument({
              text(chunk) { text += chunk.text; }
            }).transform(new Response(fragment));
            await parsed.text();
            labels.push(text.trim());
          }
          return Response.json(labels);
        }
      };`,
    }),
  );
  try {
    const response = await parser.dispatchFetch("https://label.example.test", {
      method: "POST",
      body: JSON.stringify(matches.map((match) => match[2]!)),
    });
    const labels = (await response.json()) as string[];
    return matches.map((match, index) => ({
      href: match[1]!.match(/\bhref="([^"]*)"/)?.[1],
      label: labels[index]!,
      attributes: match[1]!,
    }));
  } finally {
    await parser.dispose();
  }
}
