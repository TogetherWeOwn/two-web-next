import postgres from "postgres";
import { dispatchWriteBack } from "../admin/writeback";
import { alertRequestError, exceptionClass } from "../alerts";
import { signedEventReader } from "../bot/event-read";
import { warnInvalidConfigOnce } from "../config-warn";
import { databaseOptions, databaseUrl } from "../db/connection";
import { isDatabaseUnavailable } from "../db/errors";
import type { Env } from "../env";
import { ingressDenial } from "./envelope";
import { admitAgentEvent, type Answer, DEFAULT_CONFIG, type IngressConfig } from "./service";

export const AGENT_EVENTS_PATH = "/api/agent-events";

// In-process fixture seam only; deployed ingress uses its own binding, then the shared DB.
export type EnvWithAgentStore = Env & { AGENT_EVENT_SQL?: postgres.Sql };

export function ingressConfig(env: Env): IngressConfig {
  const raw = env.AGENT_EVENTS_ROUTE_PER_MINUTE;
  let routePerMinute: number;
  try {
    routePerMinute = Number(raw);
  } catch {
    routePerMinute = Number.NaN;
  }
  const validRate = Number.isInteger(routePerMinute) && routePerMinute > 0;
  if (!validRate && raw !== undefined && (typeof raw !== "string" || raw.trim() !== ""))
    warnInvalidConfigOnce("AGENT_EVENTS_ROUTE_PER_MINUTE");
  return {
    ...DEFAULT_CONFIG,
    enabled: env.AGENT_EVENTS_ENABLED === "true" || env.AGENT_EVENTS_ENABLED === "1",
    callerAgentId: env.AGENT_EVENTS_CALLER_AGENT_ID ?? "",
    stagingGuildId: env.AGENT_EVENTS_GUILD_ID || DEFAULT_CONFIG.stagingGuildId,
    productionGuildId: env.AGENT_EVENTS_PRODUCTION_GUILD_ID || DEFAULT_CONFIG.productionGuildId,
    routePerMinute: validRate ? routePerMinute : DEFAULT_CONFIG.routePerMinute,
  };
}

function bearer(header: string | null): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  return m ? m[1]! : null;
}

function answer({ body, status, headers }: Answer): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}

// Both entry points cap and buffer the upload before opening a pool or charging
// the shield. The bound handler parses only after admission and spends no second shield hit.
export async function handleAgentEvents(
  request: Request,
  env: EnvWithAgentStore,
  requestId: string,
  waitUntil: (work: Promise<unknown>) => void,
): Promise<Response> {
  const cfg = ingressConfig(env);
  if (!cfg.enabled) {
    return answer({
      status: 404,
      body: ingressDenial(
        "ingress_disabled",
        "The agent event ingress is not enabled in this environment.",
        requestId,
      ),
    });
  }
  const injected = env.AGENT_EVENT_SQL;
  // The dedicated binding wins where configured; otherwise act on the shared event rows.
  const url = injected ? undefined : (env.AGENT_DB?.connectionString ?? databaseUrl(env));
  if (!injected && !url)
    return answer({
      status: 503,
      body: ingressDenial(
        "ingress_unavailable",
        "The agent event store is not configured.",
        requestId,
      ),
    });

  const sql = injected ?? postgres(url!, databaseOptions);
  try {
    // The edge IP wins. Off-edge, use the first forwarded hop if present.
    const ip =
      request.headers.get("cf-connecting-ip") ??
      (request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null);
    const admitted = await admitAgentEvent(
      sql,
      cfg,
      bearer(request.headers.get("authorization")),
      ip,
      {
        writeBack: (writeBack) => dispatchWriteBack(env, writeBack, requestId),
        readEvent: signedEventReader({
          baseUrl: env.BOT_ENDPOINT_URL,
          keyId: env.BOT_KEY_ID,
          secret: env.BOT_SHARED_SECRET,
        }),
      },
    );
    if (!("handle" in admitted)) return answer(admitted);

    // The service audits malformed JSON as a 422 for the admitted grant.
    const body: unknown = await request.json().catch(() => null);
    return answer(await admitted.handle(body));
  } catch (err) {
    console.error("agent-events failed", { exception: exceptionClass(err) });
    alertRequestError(err, { method: "POST", route: AGENT_EVENTS_PATH, requestId });
    if (isDatabaseUnavailable(err)) {
      return answer({
        status: 503,
        headers: { "cache-control": "no-store, private", vary: "Accept" },
        body: ingressDenial(
          "ingress_unavailable",
          "The agent event store is temporarily unavailable. Try again shortly.",
          requestId,
        ),
      });
    }
    return answer({
      status: 500,
      body: ingressDenial("internal_error", "The agent event ingress failed.", requestId),
    });
  } finally {
    // The fixture owns its client. Close the request-owned pool even on refusal or error.
    if (!injected)
      waitUntil(
        sql.end({ timeout: 2 }).catch(() => {
          // A failed close must not reject the scheduled work or replace the response.
        }),
      );
  }
}
