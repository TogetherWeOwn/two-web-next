import { afterAll, beforeAll, beforeEach } from "vitest";
import { createMemberDataFixture, type MemberDataFixture } from "./member-data-db";

export function useEventReadFixture(setup: (fixture: MemberDataFixture) => void) {
  const raw = process.env.DATABASE_URL;
  if (!raw?.trim()) {
    const reason = "Event read tests require DATABASE_URL";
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
    fixture = await createMemberDataFixture(raw);
    setup(fixture);
  });
  afterAll(() => fixture?.dispose());
}
