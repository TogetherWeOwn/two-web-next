import { describe, expect, it } from "vitest";
import { FRESH_LOGIN_LOCK_WAIT_MS, withFreshLoginUserLock } from "../src/http/session";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("withFreshLoginUserLock bounded wait", () => {
  it("keeps the production wait at ten seconds", () => {
    expect(FRESH_LOGIN_LOCK_WAIT_MS).toBe(10_000);
  });

  it("a waiter proceeds after the bound when the holder never settles", async () => {
    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    const order: string[] = [];
    const holder = withFreshLoginUserLock("u-bound", async () => {
      order.push("holder-start");
      await holderGate;
      order.push("holder-done");
      return "holder";
    });
    await sleep(10);
    let waiterStarted = false;
    const waiter = withFreshLoginUserLock(
      "u-bound",
      async () => {
        waiterStarted = true;
        return "waiter";
      },
      50,
    );
    const waiterResult = await waiter;
    expect(waiterResult).toBe("waiter");
    expect(waiterStarted).toBe(true);
    expect(order).toEqual(["holder-start"]);
    releaseHolder();
    expect(await holder).toBe("holder");
    expect(order).toEqual(["holder-start", "holder-done"]);
  });

  it("settled holders keep FIFO order and release the key", async () => {
    const order: string[] = [];
    const first = withFreshLoginUserLock("u-fifo", async () => {
      await sleep(30);
      order.push("first");
    });
    const second = withFreshLoginUserLock("u-fifo", async () => {
      order.push("second");
    });
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
    let ran = false;
    await withFreshLoginUserLock("u-fifo", async () => {
      ran = true;
    });
    expect(ran).toBe(true);
  });

  it("different users never wait on each other", async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const pendingA = withFreshLoginUserLock("u-a", () => gateA);
    await sleep(10);
    let bRan = false;
    await withFreshLoginUserLock("u-b", async () => {
      bRan = true;
    });
    expect(bRan).toBe(true);
    releaseA();
    await pendingA;
  });
});
