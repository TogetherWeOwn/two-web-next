import { pathToFileURL } from "node:url";
import { assertProductionCredentials } from "./production-deploy-gate.mjs";
import { readResponseText } from "../lib/response-body.mjs";

const worker = "two-web-privacy-edge-production";

export async function detachPrivacy(env, fetchImpl) {
  assertProductionCredentials(env);
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  if (!/^[a-f0-9]{32}$/i.test(account)) throw new Error("Invalid Cloudflare account ID");

  // Delete only the dedicated Worker. No route lookup or force deletion is needed.
  const response = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${worker}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    },
  );
  const failure = new Error(`Privacy Worker deletion failed (HTTP ${response.status})`);
  if (!response.ok && response.status !== 404) throw failure;

  const body = await readResponseText(response);
  if (response.ok && !body) return "Privacy Worker deleted.";
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw failure;
  }
  const errors = payload?.errors;
  if (response.ok && payload?.success === true && Array.isArray(errors) && !errors.length) {
    return "Privacy Worker deleted.";
  }
  if (
    response.status === 404 &&
    payload?.success === false &&
    Array.isArray(errors) &&
    errors.length === 1
  ) {
    const [error] = errors;
    // Wrangler identifies a missing Worker by 10007. Never override an unknown code with text.
    if (
      error?.code === 10007 ||
      (error?.code === undefined && /^route not found\.?$/i.test(error?.message))
    ) {
      return "Privacy Worker or route already absent. Nothing to detach.";
    }
  }
  throw failure;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(await detachPrivacy(process.env, fetch));
}
