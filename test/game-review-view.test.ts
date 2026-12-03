import { describe, expect, it } from "vitest";
import { OWN_STATUS, reviewNotice, scoreSummary, stars } from "../src/games/review-view";

describe("game review section copy", () => {
  it("shows the score only from three published reviews", () => {
    expect(scoreSummary(null)).toBe("A score shows once 3 member reviews are published.");
    expect(scoreSummary({ average: 4, count: 3 })).toBe("4.0 out of 5 from 3 member reviews");
    expect(scoreSummary({ average: 3.7, count: 12 })).toBe("3.7 out of 5 from 12 member reviews");
    expect(stars(3)).toBe("★★★☆☆");
  });

  it("maps form outcomes to fixed copy and never echoes the query value", () => {
    expect(reviewNotice(null)).toBeNull();
    expect(reviewNotice("saved")).toMatch(/once a moderator approves it/);
    expect(reviewNotice("400")).toMatch(/consent box/);
    for (const value of ["constructor", "<b>x</b>", "500"])
      expect(reviewNotice(value)).toBe("Something went wrong. Try again.");
    expect(OWN_STATUS.hidden).toMatch(/not public/);
  });
});
