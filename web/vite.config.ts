import adapter from "@sveltejs/adapter-cloudflare";
import { sveltekit } from "@sveltejs/kit/vite";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { kitRetirementBuild } from "./scripts/kit-retirement-build.mjs";

const cloudflare = adapter();
const retirement = kitRetirementBuild(cloudflare, process.env.KIT_RETIREMENT_GUARD);

// csrf.trustedOrigins ['*'] turns off Kit's built-in pre-hook form check only:
// that check answers cross-origin form/text-plain/bodyless POSTs with a bare
// 403 before hooks.handle runs, so those refusals would leave without the
// hardened envelope (no CSP, no no-store, no renderer marker) and without the
// Sec-Fetch-Site fallback. The hook's isSameOriginAllowed enforces the same
// rule for every content type (mirrors Hono's sameOrigin, exact exemptions
// only, body unread), so the duplicate check only hid the hardened gate.
// Remote-function origin checks ignore trustedOrigins; keep that feature off.
export default defineConfig({
  plugins: [
    tailwindcss(),
    ...(retirement ? [retirement.plugin] : []),
    sveltekit({
      adapter: retirement?.adapter ?? cloudflare,
      // A refusal is rendered at an internal path and served at the visitor's,
      // so its stylesheet links cannot be relative.
      paths: { relative: false },
      csrf: { trustedOrigins: ["*"] },
      experimental: { remoteFunctions: false },
    }),
    {
      name: "kit-postgres-node-analysis",
      enforce: "post",
      configEnvironment: {
        order: "post",
        handler(name, config) {
          // Kit analyzes routes in Node, where postgres's Workerd export cannot
          // load cloudflare:sockets. Keep every other dependency eligible for
          // Vite bundling and let Wrangler choose the Worker transport later.
          if (name === "ssr") (config.resolve ??= {}).noExternal = [/^(?!postgres$)/];
        },
      },
    },
  ],
  environments: {
    ssr: {
      build: {
        minify: true,
        rolldownOptions: {
          transform: {
            define: {
              ...(process.env.SSR_CAPTURE_FIXTURE === "true"
                ? {}
                : { __TWO_LOCAL_CAPTURE__: "false" }),
              ...(process.env.TWO_WEB_1033_COMPAT === "true"
                ? { __TWO_WEB_1033_COMPAT__: "true" }
                : {}),
            },
          },
          output: {
            minify: { compress: false, mangle: false, codegen: true },
            comments: { annotation: false, jsdoc: false, legal: true },
            codeSplitting: {
              groups: [
                {
                  name: "site-shell",
                  test: /\/(?:src\/brand-lockup\.ts|web\/src\/lib\/(?:EmberHeader|ErrorShell)\.svelte)$/,
                },
                {
                  name: "admin-errors",
                  test: /\/web\/src\/(?:lib\/(?:AdminShell\.svelte|admin-read-retry\.ts)|routes\/admin\/(?:join-attempts\/)?\+error\.svelte)$/,
                },
                {
                  name: "content",
                  test: /\/(?:src\/(?:screens\/(?:about|faq|rules|privacy|join)\.tsx|(?:about|faq|rules|privacy)-content\.ts)|web\/src\/(?:lib\/ContentLeaf\.svelte|routes\/(?:about|faq|rules|privacy|join)\/\+page\.svelte))$/,
                },
                {
                  name: "admin",
                  test: /\/(?:src\/(?:admin\/|index\.tsx$)|web\/src\/routes\/(?:\+page\.svelte$|admin\/.*\.svelte$))/,
                },
                {
                  name: "profiles",
                  test: /\/src\/(?:profiles\/|hotzones\/|kit-hotzones\.ts$|lib\/ProfileView\.svelte$|routes\/(?:leaderboards\/members|hotzones(?:\/\[signal\])?)\/\+(?:page|error)\.svelte$)/,
                },
                {
                  name: "events",
                  test: /\/src\/(?:events\/|kit-(?:past-)?events(?:-html)?\.tsx?$|lib\/Event(?:Detail|Card|Missing|Gone)\.svelte$|routes\/events\/past\/\+page\.svelte$)/,
                },
              ],
            },
          },
        },
      },
    },
  },
});
