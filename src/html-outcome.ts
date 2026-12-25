import { type Context } from "./http/context";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { bufferedMemberHtml } from "./member-reads";

export type HtmlOutcomeBody = string | Promise<string> | unknown;

export interface HtmlOutcomeRendererObject<TModel> {
  render(model: TModel): HtmlOutcomeBody;
}

export type HtmlOutcomeRenderer<TModel> =
  | HtmlOutcomeRendererObject<TModel>
  | ((model: TModel) => HtmlOutcomeBody);

export interface HtmlOutcome<TModel> {
  model: TModel;
  renderer: HtmlOutcomeRenderer<TModel>;
  status?: ContentfulStatusCode;
  headers?: Record<string, string>;
}

const rendered = new WeakMap<object, Promise<unknown>>();

function renderOnce<TModel>(outcome: HtmlOutcome<TModel>): Promise<unknown> {
  const key = outcome as unknown as object;
  const hit = rendered.get(key);
  if (hit) return hit;
  const pending = Promise.resolve().then(() =>
    typeof outcome.renderer === "function"
      ? outcome.renderer(outcome.model)
      : outcome.renderer.render(outcome.model),
  );
  rendered.set(key, pending);
  return pending;
}

/**
 * Render one HTML outcome: buffer the injected renderer's bytes, then answer
 * with the controller's status and headers. Extra headers are set on the
 * finished response (never via c.header() pre-render, which would not survive
 * the buffered copy). Never reads sessions or the database itself: offering
 * recovery must work during an outage.
 */
export async function renderHtmlOutcome<TModel>(
  c: Context,
  outcome: HtmlOutcome<TModel>,
): Promise<Response> {
  const body = await renderOnce(outcome);
  const res = await bufferedMemberHtml(c, body as string, outcome.status ?? 200);
  if (outcome.headers) {
    for (const [name, value] of Object.entries(outcome.headers)) {
      res.headers.set(name, value);
    }
  }
  return res;
}
