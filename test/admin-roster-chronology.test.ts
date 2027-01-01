import { renderRoster } from "./helpers/admin-pages";
import { describe, expect, it } from "vitest";
import type { RosterEntry } from "../src/admin/reads";

const row = (userId: string, answeredAt: Date): RosterEntry => ({
  userId,
  username: `Member ${userId}`,
  status: "going",
  answeredAt,
});

describe("Roster chronology", () => {
  it("labels a valid instant in UTC while keeping the exact machine instant", async () => {
    const out = await renderRoster([row("u1", new Date("2026-03-08T07:00:00.000Z"))]);
    expect(out).toContain(
      '<time datetime="2026-03-08T07:00:00.000Z">2026-03-08 07:00:00 UTC</time>',
    );
    expect(out).toContain('class="admin-chronology"');
  });

  it("keeps exact UTC labels on both sides of the DST boundary", async () => {
    const out = await renderRoster([
      row("u1", new Date("2026-03-08T06:59:59.000Z")),
      row("u2", new Date("2026-11-01T06:00:00.000Z")),
    ]);
    expect(out).toContain(
      '<time datetime="2026-03-08T06:59:59.000Z">2026-03-08 06:59:59 UTC</time>',
    );
    expect(out).toContain(
      '<time datetime="2026-11-01T06:00:00.000Z">2026-11-01 06:00:00 UTC</time>',
    );
  });

  it("keeps an unusable timestamp visible without dropping the sibling row", async () => {
    const out = await renderRoster([
      row("u1", new Date("2026-10-01T12:00:00.000Z")),
      row("u2", new Date(Number.NaN)),
    ]);
    expect(out).toContain("Unrenderable time");
    expect(out).toContain(
      '<time datetime="2026-10-01T12:00:00.000Z">2026-10-01 12:00:00 UTC</time>',
    );
    expect(out).toContain("Member u2");
  });

  it("explains that Answered is the latest response update in UTC", async () => {
    expect(await renderRoster([row("u1", new Date("2026-10-01T12:00:00.000Z"))])).toContain(
      "latest response update in UTC, not the original waitlist join time.",
    );
  });
});
