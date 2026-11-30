import type { Context } from "hono";
import type { QueuePreviewVars } from "./queue-preview";
import type { ValidationError } from "./validation";

function formData(body: Record<string, string | File>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

// A malformed multipart body rejects the parse: answer 400 instead of throwing
// into the alerting 500 path. Null means the caller must refuse the write.
export async function parsedForm(
  c: Context<QueuePreviewVars>,
): Promise<Record<string, unknown> | null> {
  try {
    return formData(await c.req.parseBody());
  } catch {
    return null;
  }
}

/** Validation errors re-render the form (422). */
export function formError(
  c: Context<QueuePreviewVars>,
  err: ValidationError,
  render: (
    errors: Record<string, string>,
    values: Record<string, unknown>,
  ) => Response | Promise<Response>,
  values: Record<string, unknown>,
): Response | Promise<Response> {
  c.status(422);
  return render(err.fields, values);
}
