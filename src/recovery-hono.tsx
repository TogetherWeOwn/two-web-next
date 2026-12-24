import { Recovery } from "./pages";
import type { RecoveryModel } from "./recovery-outcome";
import { renderSitePage } from "./site-page";

export const honoRecoveryRenderer = (model: RecoveryModel) => (
  <Recovery
    title={model.title}
    message={model.message}
    retryUrl={model.retryUrl}
    retryLabel={model.retryLabel}
    supportReference={model.supportReference}
  />
);

export async function renderJoinRecovery(model: RecoveryModel, status: 200 | 503) {
  const body = await renderSitePage({ kind: "recovery", recovery: model });
  return new Response(body, {
    status,
    headers: {
      "cache-control": "no-store, private",
      "content-type": "text/html; charset=UTF-8",
    },
  });
}
