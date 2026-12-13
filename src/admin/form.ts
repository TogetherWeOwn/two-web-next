import type { Context } from "hono";
import type { QueuePreviewVars } from "./queue-preview";

function formData(body: Record<string, string | File>): Record<string, unknown> {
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
    return formData(await c.req.parseBody());
  } catch {
    return null;
  }
}
