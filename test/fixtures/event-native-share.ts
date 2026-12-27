import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { build, type PluginBuild } from "esbuild";
import { events } from "../../src/db/admin-schema";
import type { Db } from "../../src/db/index";
import type { Env } from "../../src/env";
import { resolveKitEventDetail, type KitEventDetailStore } from "../../src/events/kit-detail";
import type { EventLink } from "../../src/events/reads";
import { createMemorySessionStore } from "../../src/sessions";

export const SHARE_ORIGIN = "https://events.example.test";
export const SHARE_KEY = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
export const SHARE_PATH = `/e/${SHARE_KEY}`;
export const SHARE_TITLE = 'Chess "night" & friends ♟';
export const SHARE_CANONICAL = "https://events.example.test/e/01ARZ3NDEKTSV4RRFFQ69G5FAV";
export const PRIVATE_NAME = "private-member-fixture";
export const PRIVATE_ID = "100000000000000003";
export const SHARE_QUERY = "?attendees=2&next=%2Fprofile&source=private-context#account-context";
export const SHARE_VIEWS = ["Kit"] as const;
export type ShareView = (typeof SHARE_VIEWS)[number];
type Viewer = "guest" | "member" | "moderator";
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SECRET = "test-session-secret-at-least-32-bytes-long";

function eventRow(status: string, title: string): typeof events.$inferSelect {
  const start = new Date("2035-01-10T20:00:00Z");
  return {
    id: 1,
    eventKey: SHARE_KEY,
    icsSequence: 1n,
    title,
    game: "Chess",
    description: "Public description; not part of the native payload.",
    startsAt: start,
    endsAt: new Date("2035-01-10T22:00:00Z"),
    timezone: "UTC",
    location: "The lobby",
    capacity: 10,
    status,
    rsvpOpen: true,
    discordEventId: null,
    discordSyncFailedAt: null,
    discordSyncFailureCode: null,
    syncRevision: 1,
    syncedRevision: 0,
    agentGrantId: null,
    proofMarker: null,
    agentVersion: 1,
    createdBy: null,
    recurrenceFrequency: null,
    recurrenceCount: null,
    recurrenceEndsOn: null,
    parentEventId: null,
    recurrenceIndex: null,
    createdAt: start,
    updatedAt: start,
  };
}

/** Stylesheets the pages import with `?url`, by the address the page links. */
export const shareStylesheets = new Map<string, string>();

let renderers: Promise<Record<string, (model: unknown) => string>> | undefined;
function kitRenderers() {
  renderers ??= (async () => {
    const scratch = mkdtempSync(
      join(
        process.env.PAPERCLIP_RUN_SCRATCH_DIR ?? process.env.PAPERCLIP_SCRATCH_DIR ?? tmpdir(),
        "native-share-",
      ),
    );
    try {
      const webRequire = createRequire(new URL("../../web/package.json", import.meta.url));
      const { compile } = webRequire("svelte/compiler") as {
        compile(
          source: string,
          options: { generate: string; dev: boolean; filename: string; css: "injected" },
        ): {
          js: { code: string };
        };
      };
      const entry = join(scratch, "entry.mjs");
      const outfile = join(scratch, "render.mjs");
      writeFileSync(
        entry,
        `import {render} from 'svelte/server';
${["Detail", "Gone", "Missing"]
  .map(
    (name) => `import ${name} from ${JSON.stringify(join(ROOT, `web/src/lib/Event${name}.svelte`))};
export function render${name}(model) { const {head,body}=render(${name},{props:{model}}); return ${JSON.stringify(readFileSync(join(ROOT, "web/src/app.html"), "utf8"))}.replace('%sveltekit.head%',head).replace('%sveltekit.body%',body); }`,
  )
  .join("\n")}`,
      );
      await build({
        entryPoints: [entry],
        bundle: true,
        platform: "node",
        format: "esm",
        outfile,
        logLevel: "warning",
        absWorkingDir: ROOT,
        tsconfigRaw: { compilerOptions: {} },
        nodePaths: [join(ROOT, "web/node_modules"), join(ROOT, "node_modules")],
        alias: { "#lib": join(ROOT, "web/src/lib") },
        plugins: [
          {
            name: "native-share-existing-ssr",
            setup(plugin: PluginBuild) {
              plugin.onLoad({ filter: /\.svelte$/ }, (args) => ({
                contents: compile(readFileSync(args.path, "utf8"), {
                  generate: "server",
                  dev: false,
                  filename: args.path,
                  css: "injected",
                }).js.code,
                loader: "js",
                resolveDir: dirname(args.path),
              }));
              plugin.onLoad({ filter: /\.css$/ }, async ({ path, suffix }) => {
                if (!suffix.startsWith("?url")) return;
                const css = await build({ entryPoints: [path], bundle: true, write: false });
                const address = `/_app/immutable/assets/${basename(path)}`;
                shareStylesheets.set(address, css.outputFiles[0]!.text);
                return { contents: address, loader: "text" };
              });
            },
          },
        ],
      });
      return await import(pathToFileURL(outfile).href);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  })();
  return renderers;
}

export async function nativeShareFixture(
  _view: ShareView,
  options: {
    viewer?: Viewer;
    status?: string;
    title?: string;
    missing?: boolean;
    search?: string;
    kitRelated?: EventLink[];
  } = {},
): Promise<{ html: string; status: number }> {
  const {
    viewer = "guest",
    status = "published",
    title = SHARE_TITLE,
    missing = false,
    search = SHARE_QUERY,
    kitRelated = [],
  } = options;
  const row = eventRow(status, title);
  const member = viewer !== "guest";
  const moderator = viewer === "moderator";
  const store = createMemorySessionStore();
  const env = {
    APP_URL: `${SHARE_ORIGIN}/`,
    SESSION_SECRET: SECRET,
    SESSION_STORE: store,
  } as unknown as Env;
  const data: KitEventDetailStore = {
    dbForFn: async () => ({}) as Db,
    getEventFn: async () => (missing ? null : { ...row, goingCount: 1, goingOccupancy: 1 }),
    neighborsFn: async () => ({ previous: null, next: null }),
    relatedFn: async () => kitRelated,
    attendeesFn: async () => [{ id: PRIVATE_ID, name: PRIVATE_NAME }],
    viewerRsvpFn: async () => ({ status: "going", syncedToDiscordAt: null }),
    waitlistFn: async () => null,
    suggestionsFn: async () => [],
  };
  const outcome = await resolveKitEventDetail({
    key: SHARE_KEY,
    search: search.split("#")[0]!,
    path: SHARE_PATH,
    env,
    session: member
      ? {
          status: "authenticated",
          session: {
            userId: PRIVATE_ID,
            username: PRIVATE_NAME,
            avatar: null,
            member: true,
            moderator,
          },
        }
      : { status: "guest", session: null },
    joinResult: null,
    setHeaders: () => {},
    store: data,
  });
  const kit = await kitRenderers();
  if (outcome.kind === "ok") return { html: kit.renderDetail!(outcome.model), status: 200 };
  if (outcome.kind === "gone") return { html: kit.renderGone!(outcome.model), status: 410 };
  if (outcome.kind === "missing") return { html: kit.renderMissing!(outcome.model), status: 404 };
  throw new Error(`Unexpected fixture outcome: ${outcome.kind}`);
}

export function nativeShareButtonMarkup(html: string) {
  const text = (markup: string) =>
    Array.from(markup.matchAll(/<!--[\s\S]*?-->|<[^>]*>|([^<]+)/g), (match) => match[1] ?? "")
      .join("")
      .trim();
  const attributes = (opening: string) =>
    new Map(
      Array.from(opening.matchAll(/\s([\w-]+)=(?:"([^"]*)"|'([^']*)')/g), (match) => [
        match[1]!,
        match[2] ?? match[3]!,
      ]),
    );
  const labels = new Map<string, string>();
  for (const opening of html.matchAll(/<([a-z][\w:-]*)\b[^>]*>/gi)) {
    const id = attributes(opening[0]).get("id");
    if (!id) continue;
    const start = opening.index + opening[0].length;
    const end = html.indexOf(`</${opening[1]}>`, start);
    if (end !== -1) labels.set(id, text(html.slice(start, end)));
  }
  return (html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? []).filter((button) => {
    const attrs = attributes(button.slice(0, button.indexOf(">") + 1));
    const labelledBy = (attrs.get("aria-labelledby") ?? "")
      .split(/\s+/)
      .filter((id) => labels.has(id));
    const name = labelledBy.length
      ? labelledBy.map((id) => labels.get(id)).join(" ")
      : attrs.get("aria-label") || text(button);
    return /^share(?: this)?(?: event)?$/i.test(name.trim());
  });
}
