import type { Env } from "../env";

export type Next = () => Promise<void>;
type Variables<E> = {
  requestId: string | undefined;
  authStatusEnabled?: boolean;
  adminActor?: import("../admin/guard").Actor;
  access?: import("../admin/guard").AccessDecl;
} & (E extends { Variables: infer V } ? V : {});
type FormValue = string | File;
type Fields = Record<string, FormValue | FormValue[]>;
type ResponseHeaders = Record<string, string>;

/** Per-request state shared by admission, the handler and the audit boundary.
 * Routing and path parameter selection belong to the caller. */
export interface Context<E = unknown> {
  env: Env;
  req: {
    raw: Request;
    readonly method: string;
    readonly url: string;
    readonly path: string;
    param?(name: string): string | undefined;
    readonly matchedRoutes?: readonly { path: string }[];
    readonly routeIndex?: number;
    header(name: string): string | undefined;
    queries(name: string): string[] | undefined;
  };
  get<K extends keyof Variables<E>>(key: K): Variables<E>[K];
  set<K extends keyof Variables<E>>(key: K, value: Variables<E>[K]): void;
  error?: Error;
  res: Response;
  readonly finalized: boolean;
  status(code: number): void;
  header(name: string, value: string, options?: { append?: boolean }): void;
  body(value: string | null, code?: number, headers?: ResponseHeaders): Response;
  text(value: string, code?: number, headers?: ResponseHeaders): Response;
  json(value: unknown, code?: number, headers?: ResponseHeaders): Response;
  html(
    value: string | Promise<string>,
    code?: number,
    headers?: ResponseHeaders,
  ): Response | Promise<Response>;
  redirect(location: string, code: 301 | 302 | 303 | 307 | 308): Response;
}

export function requestContext<E = unknown>(
  request: Request,
  { env, path }: { env: Env; path?: string },
): Context<E> {
  const values: Partial<Variables<E>> = {};
  const headers = new Headers();
  let status = 200;
  let response: Response | undefined;
  let finished = false;
  function body(value: string | null, code = status, extra?: ResponseHeaders, type?: string) {
    const out = new Headers(response?.headers ?? headers);
    if (type) out.set("Content-Type", type);
    for (const [key, val] of Object.entries(extra ?? {})) out.set(key, val);
    return new Response(value, { status: code, headers: out });
  }
  return {
    env,
    req: {
      raw: request,
      method: request.method,
      url: request.url,
      path: path ?? new URL(request.url).pathname,
      header(name) {
        return this.raw.headers.get(name) ?? undefined;
      },
      queries(name) {
        const entries = new URL(this.url).searchParams.getAll(name);
        return entries.length ? entries : undefined;
      },
    },
    get: (key) => values[key]!,
    set(key, value) {
      values[key] = value;
    },
    get finalized() {
      return finished;
    },
    get res() {
      return (response ??= new Response(null, { headers }));
    },
    set res(value) {
      // A replacement refusal must retain the admission headers and each cookie.
      if (response && response !== value) {
        for (const [key, val] of response.headers) {
          if (key !== "content-type" && key !== "set-cookie") value.headers.set(key, val);
        }
        const cookies = response.headers.getSetCookie();
        if (cookies.length) {
          value.headers.delete("set-cookie");
          for (const cookie of cookies) value.headers.append("set-cookie", cookie);
        }
      }
      response = value;
      finished = true;
    },
    status(code) {
      status = code;
    },
    header(name, value, options) {
      const target = response?.headers ?? headers;
      if (options?.append) target.append(name, value);
      else target.set(name, value);
    },
    body,
    text: (value, code, extra) => body(value, code, extra, "text/plain; charset=UTF-8"),
    json: (value, code, extra) => body(JSON.stringify(value), code, extra, "application/json"),
    html: async (value, code, extra) => body(await value, code, extra, "text/html; charset=UTF-8"),
    redirect: (location, code) =>
      body(null, code, {
        location: /[^\x00-\xff]/.test(location) ? encodeURI(location) : location,
      }),
  };
}

/** Admin forms take the last field. Event forms retain duplicates for the honeypot. */
export async function formFields(request: Request, all = false): Promise<Fields> {
  const fields: Fields = Object.create(null);
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded" && type !== "multipart/form-data") return fields;
  for (const [name, value] of await request.formData()) {
    const previous = fields[name];
    if (name.endsWith("[]") || (all && previous !== undefined)) {
      if (Array.isArray(previous)) previous.push(value);
      else fields[name] = previous === undefined ? [value] : [previous, value];
    } else fields[name] = value;
  }
  return fields;
}
