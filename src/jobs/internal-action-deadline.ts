import { BotTransportError } from "./types";

export const INTERNAL_ACTION_DEADLINE_MS = 10_000;

export async function withInternalActionDeadline<T>(
  op: Promise<T>,
  ms: number = INTERNAL_ACTION_DEADLINE_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BotTransportError(`internal action timed out after ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([op, deadline]);
  } finally {
    clearTimeout(timer!);
  }
}
