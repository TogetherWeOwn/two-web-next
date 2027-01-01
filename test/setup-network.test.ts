import { afterAll, expect, it, vi } from "vitest";

const target = "https://outside-fixture.invalid/widget.json";
const dispatch = vi.fn(() => {
  throw new Error("Synthetic transport must never be reached");
});
let caught: unknown;

it.fails("fails the test even when the external fetch error is caught", async () => {
  const init = { redirect: "follow" as const, dispatcher: { dispatch } };
  try {
    await fetch(new Request(target), init);
  } catch (error) {
    caught = error;
  }
});

afterAll(() => {
  expect(caught).toMatchObject({ message: expect.stringContaining(new URL(target).origin) });
  expect(dispatch).not.toHaveBeenCalled();
});
