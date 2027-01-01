import { AsyncLocalStorage } from "node:async_hooks";
import { type Dispatcher, getGlobalDispatcher } from "undici";
import { aroundAll, aroundEach } from "vitest";

const nativeFetch = globalThis.fetch;
const loopbackHosts = new Set(["127.0.0.1", "[::1]", "localhost"]);
const testScope = new AsyncLocalStorage<{ name: string; attempts: Error[] }>();
const unreported = new Set<Error>();

function checkDestination(url: URL) {
  if (loopbackHosts.has(url.hostname) || url.protocol === "data:" || url.protocol === "blob:") {
    return;
  }
  const scope = testScope.getStore();
  const error = new Error(
    `Blocked external fetch to ${url.origin}${scope ? ` in ${scope.name}` : ""}`,
  );
  scope?.attempts.push(error);
  unreported.add(error);
  throw error;
}

// Install beneath vi.stubGlobal and spies so suites can provide their own clients.
globalThis.fetch = async (input, init: RequestInit & { dispatcher?: Dispatcher } = {}) => {
  checkDestination(new URL(input instanceof Request ? input.url : input));
  const upstream = init.dispatcher ?? getGlobalDispatcher();
  const dispatch: Dispatcher.Dispatch = (options, handler) => {
    // Native fetch dispatches each redirect hop separately.
    checkDestination(new URL(options.origin!));
    return upstream.dispatch(options, handler);
  };
  const guardedInit = { ...init, dispatcher: { dispatch } };
  return nativeFetch(input, guardedInit);
};

async function reportAfter(run: () => Promise<void>, attempts: Iterable<Error>) {
  const failures: unknown[] = [];
  try {
    await run();
  } catch (error) {
    failures.push(error);
  }
  const networkErrors = [...attempts];
  if (networkErrors.length) {
    throw new AggregateError(
      [...failures, ...networkErrors],
      networkErrors.map((error) => error.message).join("\n"),
      failures.length ? { cause: failures[0] } : undefined,
    );
  }
  if (failures.length) throw failures[0];
}

aroundEach(async (runTest, { task }) => {
  const attempts: Error[] = [];
  try {
    await reportAfter(() => testScope.run({ name: task.name, attempts }, runTest), attempts);
  } finally {
    for (const error of attempts) unreported.delete(error);
  }
});

// Check suite hooks, module initialization and work that outlives its test.
aroundAll((runSuite) => reportAfter(runSuite, unreported));
