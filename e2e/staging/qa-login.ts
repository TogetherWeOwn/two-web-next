import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { QA_HEADER, STAGING_APP_URL } from "../../src/qa";
import { requireStagingOrigin } from "../staging-guard.mjs";
import { qaLogin } from "../qa-request.mjs";
import { memberStorageState, moderatorStorageState } from "./fixtures";

const stagingOrigin = requireStagingOrigin(STAGING_APP_URL);

async function login(identity: "qa-member" | "qa-moderator", path: string): Promise<void> {
  const token = process.env.QA_AUTH_TOKEN;
  if (!token) throw new Error("Missing QA_AUTH_TOKEN staging Environment secret");
  const state = await qaLogin({ origin: stagingOrigin, identity, token, header: QA_HEADER });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state));
}

export async function loginQaIdentities(): Promise<void> {
  await login("qa-member", memberStorageState);
  await login("qa-moderator", moderatorStorageState);
}

export async function loginQaMember(): Promise<void> {
  await login("qa-member", memberStorageState);
}

export async function loginQaModerator(): Promise<void> {
  await login("qa-moderator", moderatorStorageState);
}
