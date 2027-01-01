import { AsyncLocalStorage } from "node:async_hooks";
import type { Env } from "../../src/env";

type WorkerContext = {
  env: Env;
  ctx?: Pick<ExecutionContext, "waitUntil">;
};

// Cached Kit server modules and fresh fixture imports must use the same
// request context, even when Vitest resets its module cache.
const contextKey = Symbol.for("two-web-next.test.worker-context");
const scope = globalThis as typeof globalThis & {
  [key: symbol]: AsyncLocalStorage<WorkerContext> | undefined;
};
export const worker = (scope[contextKey] ??= new AsyncLocalStorage<WorkerContext>());

export const env = new Proxy({} as Env, {
  get: (_, key) => Reflect.get(worker.getStore()?.env ?? {}, key),
  has: (_, key) => Reflect.has(worker.getStore()?.env ?? {}, key),
  ownKeys: () => Reflect.ownKeys(worker.getStore()?.env ?? {}),
  getOwnPropertyDescriptor: (_, key) => {
    const descriptor = Object.getOwnPropertyDescriptor(worker.getStore()?.env ?? {}, key);
    return descriptor && { ...descriptor, configurable: true };
  },
});
export const waitUntil = (work: Promise<unknown>) => worker.getStore()?.ctx?.waitUntil(work);
