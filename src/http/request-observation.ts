import { AsyncLocalStorage } from "node:async_hooks";
import { sanitizeExceptionClass } from "../exception-class";
import { releaseFields, type ReleaseFields, type VersionMetadata } from "../release-tag";
import { selectRequestId } from "./request-log";

export type HttpResult = ReleaseFields & {
  request_id: string;
  route: string;
  status: number;
  duration_ms: number;
  error_class: string | null;
};

type GamesBrowse = {
  duration_ms: number;
  outcome: "results" | "empty" | "failure";
};

type Observation = {
  request: Request;
  route: string;
  error?: { errorClass: string; stack: string[] };
  phases?: object;
  gamesBrowse?: GamesBrowse;
  onCompletion: Array<(result: HttpResult) => void>;
};

const observations = new AsyncLocalStorage<Observation>();
const responseStatuses = new WeakMap<Response, number>();
const referenceKey = Symbol.for("two-web-next.request-references");
type Reference = { id: string; result?: HttpResult };
const scope = globalThis as typeof globalThis & { [referenceKey]?: WeakMap<Request, Reference> };
const references = (scope[referenceKey] ??= new WeakMap<Request, Reference>());

export const kitLogRoute = (route?: { id?: string | null } | null) => route?.id ?? "unmatched";

export function exceptionClass(err: unknown): string {
  try {
    const name = err instanceof Error ? err.constructor?.name || err.name || "Error" : typeof err;
    return sanitizeExceptionClass(name);
  } catch {
    return "unknown";
  }
}

export function requestReference(request: Request): string {
  const known = references.get(request);
  if (known) return known.id;
  const id = selectRequestId(request.headers.get("cf-ray"));
  references.set(request, { id });
  return id;
}

export function withObservedStatus(response: Response, status: number): Response {
  responseStatuses.set(response, status);
  return response;
}

export function setObservedRoute(request: Request, route: string, phases?: object): boolean {
  const active = observations.getStore();
  if (active?.request !== request) return false;
  active.route = route;
  if (phases) active.phases = phases;
  return true;
}

// Keep only known Worker bundle filenames and numeric source positions. Never
// serialize exception messages, function names, causes, or arbitrary stack text.
const WORKER_FRAME =
  /^\s+at (?:[^()]* \()?(?:[^\s()?#]*[/\\])?((?:_worker|worker|kit-adapter|index)\.js):([0-9]{1,8}):([0-9]{1,8})\)?$/gm;
function workerStack(error: unknown): string[] {
  try {
    if (!(error instanceof Error) || typeof error.stack !== "string") return [];
    const frames = error.stack.slice(0, 8192).matchAll(WORKER_FRAME);
    return Array.from(frames, ([, file, line, column]) => `${file}:${line}:${column}`).slice(0, 12);
  } catch {
    return [];
  }
}

const ERROR_CLASSES =
  /^(?:Error|TypeError|RangeError|SyntaxError|URIError|EvalError|ReferenceError|AggregateError|AlertProbeError|InviteConfigError|MemberReadRefused|PostgresError|DrizzleQueryError)$(?![\s\S])/;

export function observeHttpError(
  error: unknown,
  errorClass: string,
  onCompletion?: (result: HttpResult, label: string) => void,
  request?: Request,
): boolean {
  const active = observations.getStore();
  const target = request ?? active?.request;
  const result = target && references.get(target)?.result;
  const label = ERROR_CLASSES.test(errorClass) ? errorClass : "Error";
  if (result) onCompletion?.(result, label);
  else if (active && active.request === target) {
    active.error ??= { errorClass: label, stack: workerStack(error) };
    if (onCompletion) active.onCompletion.push((completion) => onCompletion(completion, label));
  } else return false;
  return true;
}

export function durationSince(started: number): number {
  return Math.max(0, Math.round((performance.now() - started) * 100) / 100);
}

export async function observeGamesBrowse<T extends { games: readonly unknown[] }>(
  request: Request,
  read: () => Promise<T>,
): Promise<T> {
  const active = observations.getStore();
  if (active?.request !== request || active.route !== "/games") return read();

  const started = performance.now();
  let outcome: GamesBrowse["outcome"] = "failure";
  try {
    const result = await read();
    outcome = result.games.length ? "results" : "empty";
    return result;
  } finally {
    const elapsed = durationSince(started);
    if (Number.isFinite(elapsed)) {
      active.gamesBrowse ??= { duration_ms: Math.min(elapsed, 60_000), outcome };
    }
  }
}

export async function observeHttpRequest(
  request: Request,
  metadata: VersionMetadata,
  work: () => Promise<Response>,
  route = "unmatched",
): Promise<Response> {
  if (observations.getStore()?.request === request) return work();
  const id = requestReference(request);
  const active: Observation = { request, route, onCompletion: [] };
  const started = performance.now();
  return observations.run(active, async () => {
    let status = 500;
    try {
      const response = await work();
      status = responseStatuses.get(response) ?? response.status;
      return response;
    } catch (error) {
      observeHttpError(error, exceptionClass(error));
      throw error;
    } finally {
      const result: HttpResult = {
        request_id: id,
        route: active.route,
        status,
        duration_ms: durationSince(started),
        error_class: active.error?.errorClass ?? (status >= 400 ? `HTTP_${status}` : null),
        ...releaseFields(metadata),
      };
      references.set(request, { id, result });
      const colo = (request.cf as { colo?: unknown } | undefined)?.colo;
      console.log(
        JSON.stringify({
          event: "http.request",
          ...result,
          method: request.method,
          colo: typeof colo === "string" && /^[A-Z]{3}$/.test(colo) ? colo : null,
          ...(active.error ? { stack: active.error.stack } : {}),
          ...(active.phases ? { calendar_phase_ms: active.phases } : {}),
          ...(active.gamesBrowse ? { games_browse: active.gamesBrowse } : {}),
        }),
      );
      for (const emit of active.onCompletion.splice(0)) {
        try {
          emit(result);
        } catch {
          console.warn("Request alert sink failed.");
        }
      }
    }
  });
}
