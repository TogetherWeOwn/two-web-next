import { afterAll, beforeAll, beforeEach } from "vitest";
import { createMemberDataFixture, type MemberDataFixture } from "./member-data-db";

export function useEventReadFixture(
  setup: (fixture: MemberDataFixture) => void | Promise<void>,
  suite = "Event read tests",
  opts: { max?: number } = {},
) {
  const raw = process.env.DATABASE_URL;
  if (!raw?.trim()) {
    const reason = `${suite} require DATABASE_URL`;
    if (
      process.env.CI === "true" ||
      process.env.CI === "1" ||
      process.env.GITHUB_ACTIONS === "true"
    )
      throw new Error(reason);
    beforeEach(({ skip }) => skip(reason));
    return;
  }

  let fixture: MemberDataFixture | undefined;
  beforeAll(async () => {
    fixture = await createMemberDataFixture(raw, opts);
    await setup(fixture);
  });
  afterAll(() => fixture?.dispose());
}
