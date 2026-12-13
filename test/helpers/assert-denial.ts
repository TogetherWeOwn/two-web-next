import { expect } from "vitest";
import { MemberReadRefused } from "../../src/member-reads";

export async function assertDenialThrows(
  promise: PromiseLike<unknown>,
): Promise<MemberReadRefused> {
  let thrown: unknown;
  let rejected = false;
  try {
    await promise;
  } catch (error) {
    thrown = error;
    rejected = true;
  }
  expect(rejected, "expected member-read denial to reject, but it resolved").toBe(true);
  expect(thrown).toBeInstanceOf(MemberReadRefused);
  return thrown as MemberReadRefused;
}
