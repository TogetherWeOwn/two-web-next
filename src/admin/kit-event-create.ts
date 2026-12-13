export type KitEventCreateView = {
  values: Record<string, string>;
  errors: Record<string, string>;
  hasErrors: boolean;
  isDraft: boolean;
};

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function buildEventCreateView(
  values: Record<string, unknown> = {},
  errors: Record<string, string> = {},
): KitEventCreateView {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    const s = str(v);
    if (s !== "") out[k] = s;
  }
  const cleanErrors: Record<string, string> = {};
  for (const [k, v] of Object.entries(errors)) {
    if (typeof v === "string" && v !== "") cleanErrors[k] = v;
  }
  const hasErrors = Object.keys(cleanErrors).length > 0;
  return { values: out, errors: cleanErrors, hasErrors, isDraft: hasErrors };
}
