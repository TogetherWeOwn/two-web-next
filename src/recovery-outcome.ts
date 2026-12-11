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
  supportReference?: string;
}

export type RecoveryRender = (model: RecoveryModel) => Promise<Response>;

export interface RecoveryOutcomeOptions {
  status?: ContentfulStatusCode;
  headers?: Record<string, string>;
}

const DEFAULT_HEADERS: Record<string, string> = { "cache-control": "no-store, private" };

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
