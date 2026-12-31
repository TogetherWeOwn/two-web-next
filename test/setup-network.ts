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

function report(attempts: Iterable<Error>) {
  const errors = [...attempts];
  if (errors.length)
    throw new AggregateError(errors, errors.map((error) => error.message).join("\n"));
}

aroundEach(async (runTest, { task }) => {
  const attempts: Error[] = [];
  try {
    await testScope.run({ name: task.name, attempts }, runTest);
  } finally {
    for (const error of attempts) unreported.delete(error);
    report(attempts);
  }
});

// Check suite hooks, module initialization and work that outlives its test.
aroundAll(async (runSuite) => {
  try {
    await runSuite();
  } finally {
    report(unreported);
  }
});
