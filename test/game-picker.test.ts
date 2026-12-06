import { describe, expect, it } from "vitest";
import { GAME_PICKER_PATH, gamePicker } from "../src/game-picker";

const pick = (query = "") => gamePicker(new URLSearchParams(query));

describe("game picker", () => {
  it("restores a compatible pick and its filters from a permalink", () => {
    const first = pick("platforms=crossplay&size=4");
    expect(first.pick?.title).toBe("Fortnite");
    expect(first.pick?.party).toBe("PC + PS5 + Xbox Series X|S");
    expect(first.pick?.href).toBe(
      `${GAME_PICKER_PATH}?platforms=crossplay&size=4&game=fortnite#picker-result`,
    );
    const next = new URL(first.pick?.nextHref ?? "", "https://example.test");
    const shared = gamePicker(next.searchParams);
    expect(shared.filters).toEqual(first.filters);
    expect(shared.pick?.title).toBe("Helldivers 2");
    expect(shared.pick?.href).toBe(`${next.pathname}${next.search}${next.hash}`);
  });

  it("honors PC editions, shared party pools, and group size", () => {
    const pc = pick("platforms=pc&size=4&game=deep-rock-galactic");
    expect(pc.pick?.party).toBe("PC (Microsoft Store) + Xbox Series X|S / PC (Steam)");
    expect(pick("platforms=crossplay&size=4&game=deep-rock-galactic").pick).toBeNull();
    expect(pick("platforms=pc&size=3&game=it-takes-two").pick).toBeNull();
    expect(pick("platforms=pc&size=2&game=it-takes-two").pick?.title).toBe("It Takes Two");
    expect(pick("platforms=crossplay&size=2&game=fortnite").pick?.title).toBe("Fortnite");
    expect(pick("platforms=crossplay&size=5")).toMatchObject({ submitted: true, pick: null });
  });

  it("keeps the initial state distinct from malformed and unavailable selections", () => {
    expect(pick()).toMatchObject({ submitted: false, pick: null });
    expect(pick("platforms=invalid&size=4")).toMatchObject({ submitted: true, pick: null });
    expect(pick("platforms=pc&size=4.0")).toMatchObject({ submitted: true, pick: null });
    expect(pick("platforms=pc&size=4&game=%3Cunknown%3E")).toMatchObject({
      submitted: true,
      filters: { platforms: "pc", size: "4" },
      pick: null,
    });
  });
});
