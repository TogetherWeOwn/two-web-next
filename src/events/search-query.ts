export function matchQuery(raw: string | null | undefined): string | null {
  const text = (raw ?? "")
    .replace(/\u0000/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
  return text === "" ? null : text;
}
