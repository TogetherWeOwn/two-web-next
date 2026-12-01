import { AsyncLocalStorage } from "node:async_hooks";
import { exceptionClass } from "../exception-class";
import { releaseFields, workerVersionId, type VersionMetadata } from "../release-tag";
import { selectRequestId } from "./request-log";

export type HttpResult = {
  request_id: string;
  route: string;
  status: number;
  duration_ms: number;
  error_class: string | null;
  worker_version_id: string | null;
};

type Observation = {
  request: Request;
  id: string;
  route: string;
  error?: { errorClass: string; stack: string[] };
  phases?: () => object;
  result?: HttpResult;
  onCompletion: Array<(result: HttpResult) => void>;
};

const observations = new AsyncLocalStorage<Observation>();

export function requestReference(request: Request): string {
  const active = observations.getStore();
  return active?.request === request ? active.id : selectRequestId(request.headers.get("cf-ray"));
}

export function setObservedRoute(request: Request, route: string, phases?: () => object): boolean {
  const active = observations.getStore();
  if (active?.request !== request) return false;
  active.route = route;
  if (phases) active.phases = phases;
  return true;
}

// Keep only known Worker bundle filenames and numeric source positions. Never
// serialize exception messages, function names, causes, or arbitrary stack text.
function workerStack(error: unknown): string[] {
  try {
    if (!(error instanceof Error) || typeof error.stack !== "string") return [];
    return error.stack
      .slice(0, 8192)
      .split("\n")
      .slice(1)
      .flatMap((line) => {
        const frame =
          /^\s+at (?:[^()]* \()?(?:[^\s()?#]*[/\\])?((?:_worker|worker|kit-adapter|index)\.js):([0-9]{1,8}):([0-9]{1,8})\)?$/.exec(
            line,
          );
        return frame ? [`${frame[1]}:${frame[2]}:${frame[3]}`] : [];
      })
      .slice(0, 12);
  } catch {
    return [];
  }
}

export function observeHttpError(
  error: unknown,
  errorClass: string,
  onCompletion?: (result: HttpResult) => void,
): boolean {
  const active = observations.getStore();
  if (!active) return false;
  if (active.result) {
    onCompletion?.(active.result);
    return true;
  }
  active.error ??= { errorClass, stack: workerStack(error) };
  if (onCompletion) active.onCompletion.push(onCompletion);
  return true;
}

export function durationSince(started: number): number {
  return Math.max(0, Math.round((performance.now() - started) * 100) / 100);
}

export async function observeHttpRequest(
  request: Request,
  metadata: VersionMetadata,
  work: () => Promise<Response>,
  errors?: Pick<AnalyticsEngineDataset, "writeDataPoint">,
  route = "unmatched",
): Promise<Response> {
  if (observations.getStore()?.request === request) return work();
  const active: Observation = {
    request,
    id: requestReference(request),
    route,
    onCompletion: [],
  };
  const started = performance.now();
  return observations.run(active, async () => {
    let status = 500;
    try {
      const response = await work();
      status = response.status;
      return response;
    } catch (error) {
      observeHttpError(error, exceptionClass(error));
      throw error;
    } finally {
      const result: HttpResult = {
        request_id: active.id,
        route: active.route,
        status,
        duration_ms: durationSince(started),
        error_class: active.error?.errorClass ?? (status >= 400 ? `HTTP_${status}` : null),
        worker_version_id: workerVersionId(metadata),
      };
      active.result = result;
      const colo = (request.cf as { colo?: unknown } | undefined)?.colo;
      console.log(
        JSON.stringify({
          event: "http.request",
          ...result,
          method: request.method,
          colo: typeof colo === "string" && /^[A-Z]{3}$/.test(colo) ? colo : null,
          ...releaseFields(metadata),
          ...(active.error ? { stack: active.error.stack } : {}),
          ...active.phases?.(),
        }),
      );
      for (const emit of active.onCompletion) {
        try {
          emit(result);
        } catch {
          console.warn("Request alert sink failed.");
        }
      }
      active.onCompletion.length = 0;
      if (errors && result.status >= 400 && result.error_class) {
        try {
          errors.writeDataPoint({
            indexes: [result.route],
            blobs: [result.route, result.error_class],
            doubles: [1],
          });
        } catch {
          // Counter availability must not change the result of a request.
        }
      }
    }
  });
}
