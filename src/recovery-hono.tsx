// Hono JSX adapter over the shared HTML outcome renderer.
//
// /join/callback still uses these JSX bytes on both workers.
import { renderErrorDocument } from "./error-pages";
import { Recovery } from "./pages";
import type { RecoveryModel } from "./recovery-outcome";

/** Render one recovery model to Hono JSX bytes (buffered by the caller). */
export const honoRecoveryRenderer = (model: RecoveryModel) => (
  <Recovery
    title={model.title}
    message={model.message}
    retryUrl={model.retryUrl}
    retryLabel={model.retryLabel}
    inviteUrl={model.inviteUrl}
    supportReference={model.supportReference}
  />
);

export async function renderJoinRecovery(model: RecoveryModel, status: 200 | 503) {
  const body = await renderErrorDocument(honoRecoveryRenderer(model));
  return new Response(body, {
    status,
    headers: {
      "cache-control": "no-store, private",
      "content-type": "text/html; charset=UTF-8",
    },
  });
}
