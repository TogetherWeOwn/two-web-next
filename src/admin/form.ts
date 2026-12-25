import { type Context, formFields } from "../http/context";
import type { QueuePreviewVars } from "./queue-preview";

function formData(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export async function parsedForm(
  c: Context<QueuePreviewVars>,
): Promise<Record<string, unknown> | null> {
  try {
    return formData(await formFields(c.req.raw));
  } catch {
    return null;
  }
}
