// Recovery display data shared by the Hono and Kit renderers. It carries
// display copy and safe GET destinations, with no session or submitted body.
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { HtmlOutcome, HtmlOutcomeRenderer } from "./html-outcome";

export interface RecoveryModel {
  title: string;
  message: string;
  retryUrl: string;
  retryLabel: string;
  inviteUrl: string;
  // Validated request ID for the member to quote to support (the same value
  // as the response's x-request-id). Absent on models whose controller never
  // had a request ID to thread; renderers omit the line then.
  supportReference?: string;
}

export type RecoveryRender = (model: RecoveryModel) => Promise<Response>;

export interface RecoveryOutcomeOptions {
  status?: ContentfulStatusCode;
  headers?: Record<string, string>;
}

const DEFAULT_HEADERS: Record<string, string> = { "cache-control": "no-store, private" };

/**
 * Build one recovery outcome for the injected renderer. Status stays 200 and
 * the cache header stays private no-store unless the caller overrides both —
 * the adapter never changes the recovery contract, it only changes who
 * renders the bytes.
 */
export function recoveryOutcome(
  model: RecoveryModel,
  renderer: HtmlOutcomeRenderer<RecoveryModel>,
  options?: RecoveryOutcomeOptions,
): HtmlOutcome<RecoveryModel> {
  return {
    model,
    renderer,
    status: options?.status ?? 200,
    headers: options?.headers ?? { ...DEFAULT_HEADERS },
  };
}
