import { defineConfig } from "vitest/config";
import { EVENTS_CALENDAR_READ_DEADLINE_MS } from "../src/islands/contracts-calendar";
import root from "../vitest.config";

export default defineConfig({
  ...root,
  test: {
    ...root.test,
    include: ["ci/calendar-navigation-browser.test.ts"],
    expect: { poll: { timeout: EVENTS_CALENDAR_READ_DEADLINE_MS } },
  },
});
