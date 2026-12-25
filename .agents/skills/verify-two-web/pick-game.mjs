#!/usr/bin/env node
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { driveOfflineWorker } from "./offline-worker.mjs";

const [output] = process.argv.slice(2);
const doctor = output === "--doctor";
assert.ok(output && process.argv.length === 3, "Usage: pick-game.mjs --doctor | NEW_DIRECTORY");

async function pick(page, capture) {
  const size = page.getByLabel("Group size");
  const submit = page.getByRole("button", { name: "Pick a game" });
  await size.selectOption("8");
  await submit.click();
  await expect(page.getByRole("heading", { name: "No matching game" })).toBeVisible();
  await capture(page, "eight-players");

  await page.goto("/faq");
  await page.getByRole("link", { name: "Crossplay checker" }).click();
  await page.getByRole("link", { name: "Open the Game Picker" }).click();
  await size.selectOption("3");
  await capture(page, "three-players");
  await submit.press("Enter");
  await expect(page.getByRole("heading", { name: "Fortnite" })).toBeVisible();
  await page.getByRole("link", { name: "Pick another game" }).click();
  await expect(page.getByRole("heading", { name: "Helldivers 2" })).toBeVisible();
  const shared = page.url();
  assert.equal(new URL(shared).searchParams.get("game"), "helldivers-2");
  const recipient = await page.context().newPage();
  await recipient.goto(shared);
  await expect(recipient.getByRole("heading", { name: "Helldivers 2" })).toBeVisible();
  await expect(recipient.getByLabel("Group size")).toHaveValue("3");
  await expect(recipient.getByRole("radio", { name: /Crossplay/ })).toBeChecked();
  await capture(recipient, "shared-pick");
}

await driveOfflineWorker({
  output: doctor ? undefined : output,
  contextOptions: { javaScriptEnabled: false },
  async drive({ open, capture }) {
    const context = await open();
    const page = await context.newPage();
    const response = await page.goto("/tools/game-picker");
    assert.equal(response.status(), 200);
    await expect(page.getByRole("heading", { name: "Game Picker" })).toBeVisible();
    await expect(page.getByLabel("Group size")).toHaveValue("4");
    if (!doctor) await pick(page, capture);
    assert.equal((await context.cookies()).length, 0);
  },
});
