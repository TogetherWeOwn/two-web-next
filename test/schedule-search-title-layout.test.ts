import { renderCalCard } from "./helpers/event-pages";
import { expect, it } from "vitest";

import {
  document,
  scheduleSearchEvent,
  tag,
  text,
} from "./helpers/schedule-search-context-acceptance";

it("keeps a highlighted native title in one layout item inside its flex link", () => {
  const title = `${"Long community evening ".repeat(8)}NEEDLE and needle night`;
  const card = document(
    renderCalCard({
      e: scheduleSearchEvent({ title }),
      zone: "UTC",
      isPast: false,
      q: "needle",
      member: false,
      inviteUrl: "https://example.com/invite",
      loginReturnTo: null,
    }),
  );
  const link = tag(tag(card, "h3")[0]!, "a")[0]!;
  expect(link.childNodes.filter((node) => node.nodeName !== "#comment")).toHaveLength(1);
  const inline = tag(link, "span")[0]!;
  expect(inline).toBeDefined();
  expect(text(inline)).toBe(title);
  expect(tag(inline, "mark").map(text)).toEqual(["NEEDLE", "needle"]);
});
