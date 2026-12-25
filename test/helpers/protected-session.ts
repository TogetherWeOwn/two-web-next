import type { Env } from "../../src/env";
import { serveProtectedRequest } from "../../src/http/protected-request";
import type { SessionStore } from "../../src/sessions";

type Render = (id: string, path: string, method: string) => Promise<string | Response>;

/** Exercise the Kit protection boundary, varying only the session store and
 * the response rendered while a rotation, revocation or expiry races it. */
export function protectedSession(
  role: "member" | "moderator",
  store: SessionStore,
  render: Render = async (id, _path, method) =>
    method === "POST" ? `posted ${id}` : `<p>${id}</p>`,
) {
  return {
    request(path: string, init: RequestInit, env: Env) {
      const request = new Request(new URL(path, env.APP_URL), init);
      // Observe the row the gate actually read, including the winner when a
      // rotation loses. A second lookup would disturb the races under test.
      let id: string | undefined;
      const observed: SessionStore = {
        ...store,
        async get(hash) {
          const row = await store.get(hash);
          id = row?.userId;
          return row;
        },
      };
      const bindings = { ...env, SESSION_STORE: observed };
      return serveProtectedRequest(request, bindings, "0123456789abcdef", path, role, {
        access: { resource: "events", action: "view", route: "test.session" },
        async render() {
          if (!id) throw new Error("Missing session during protected render");
          const content = await render(id, path, request.method);
          return typeof content === "string"
            ? new Response(content, { headers: { "content-type": "text/html; charset=UTF-8" } })
            : content;
        },
      });
    },
  };
}

export const memberApp = (store: SessionStore) => protectedSession("member", store);
export const moderatorApp = (store: SessionStore) => protectedSession("moderator", store);
