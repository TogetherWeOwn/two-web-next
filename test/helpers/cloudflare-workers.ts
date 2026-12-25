import { AsyncLocalStorage } from "node:async_hooks";
import type { Env } from "../../src/env";

export const worker = new AsyncLocalStorage<{
  env: Env;
  ctx?: Pick<ExecutionContext, "waitUntil">;
}>();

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
